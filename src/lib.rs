use std::{env, fs, io, path::Path};
use zed_extension_api::{
    self as zed, LanguageServerId, LanguageServerInstallationStatus, Result, Worktree,
    serde_json::{self, Value},
    settings::LspSettings,
};

const SERVER_PACKAGE: &str = "@angular/language-server";
const SERVER_FLAGS_SETTING: &str = "ngserver_arguments";
// The settings that the launcher reads from its environment: [setting, variable, default].
const LAUNCHER_SETTINGS: [(&str, &str, bool); 2] = [
    (
        "template_project_scope",
        "ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE",
        true,
    ),
    (
        "template_edit_reuse",
        "ANGULAR_ZED_TEMPLATE_EDIT_REUSE",
        true,
    ),
];
const SERVER_VERSION: &str = "22.3.2";
const LAUNCHER: &str = include_str!("../launcher/launcher.mjs");

const DEPENDENCY_FILES: [&str; 5] = [
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
];

fn is_angular(read: impl Fn(&str) -> Option<String>) -> bool {
    read("angular.json").is_some()
        || DEPENDENCY_FILES
            .iter()
            .any(|file| read(file).is_some_and(|text| text.contains("@angular/core")))
}

// Zed replaces the whole argument list with `binary.arguments`, so extra ngserver flags come from `settings`.
fn server_flags(settings: Option<&Value>) -> Result<Vec<String>> {
    let Some(flags) = settings.and_then(|settings| settings.get(SERVER_FLAGS_SETTING)) else {
        return Ok(Vec::new());
    };
    serde_json::from_value(flags.clone())
        .map_err(|_| format!("the {SERVER_FLAGS_SETTING} setting must be a list of strings"))
}

// A setting never reaches ngserver as a flag. The launcher gets its variable only when it differs from its default.
fn launcher_env(settings: Option<&Value>) -> Result<Vec<(String, String)>> {
    let mut env = Vec::new();
    for (setting, variable, default) in LAUNCHER_SETTINGS {
        match settings.and_then(|settings| settings.get(setting)) {
            None => {}
            Some(Value::Bool(value)) if *value == default => {}
            Some(Value::Bool(value)) => {
                env.push((variable.to_string(), u8::from(*value).to_string()));
            }
            Some(_) => return Err(format!("the {setting} setting must be true or false")),
        }
    }
    Ok(env)
}

fn write_if_changed(path: &Path, content: &str) -> io::Result<()> {
    if fs::read_to_string(path).is_ok_and(|current| current == content) {
        return Ok(());
    }
    let temp = path.with_extension("tmp");
    fs::write(&temp, content)?;
    fs::rename(&temp, path)
}

fn install_server(id: &LanguageServerId) -> Result<()> {
    if zed::npm_package_installed_version(SERVER_PACKAGE)?.as_deref() == Some(SERVER_VERSION) {
        return Ok(());
    }
    zed::set_language_server_installation_status(
        id,
        &LanguageServerInstallationStatus::Downloading,
    );
    let result = zed::npm_install_package(SERVER_PACKAGE, SERVER_VERSION);
    let status = match &result {
        Ok(()) => LanguageServerInstallationStatus::None,
        Err(error) => LanguageServerInstallationStatus::Failed(error.clone()),
    };
    zed::set_language_server_installation_status(id, &status);
    result
}

struct AngularExtension;

impl zed::Extension for AngularExtension {
    fn new() -> Self {
        Self
    }

    fn language_server_command(
        &mut self,
        id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<zed::Command> {
        let work_dir = env::current_dir().map_err(|error| error.to_string())?;
        let launcher = work_dir.join("launcher.mjs");
        write_if_changed(&launcher, LAUNCHER)
            .map_err(|error| format!("writing {}: {error}", launcher.display()))?;
        let launcher = launcher.to_string_lossy().into_owned();
        let (args, env) = if is_angular(|file| worktree.read_text_file(file).ok()) {
            install_server(id)?;
            let settings = LspSettings::for_worktree(id.as_ref(), worktree)?.settings;
            let server_flags = server_flags(settings.as_ref())?;
            let args = [
                vec![
                    launcher,
                    worktree.root_path(),
                    work_dir.to_string_lossy().into_owned(),
                ],
                server_flags,
            ]
            .concat();
            (args, launcher_env(settings.as_ref())?)
        } else {
            (vec![launcher, "--idle".to_string()], Vec::new())
        };
        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args,
            env,
        })
    }
}

zed::register_extension!(AngularExtension);

#[cfg(test)]
mod tests {
    use super::{LAUNCHER, LAUNCHER_SETTINGS, is_angular, launcher_env, server_flags};
    use zed_extension_api::serde_json::json;

    #[test]
    fn server_flags_come_from_the_setting_in_order() {
        let settings = json!({ "ngserver_arguments": ["--logVerbosity", "verbose"] });
        assert_eq!(
            server_flags(Some(&settings)),
            Ok(vec!["--logVerbosity".to_string(), "verbose".to_string()])
        );
    }

    #[test]
    fn no_setting_gives_no_server_flags() {
        assert_eq!(server_flags(None), Ok(Vec::new()));
        assert_eq!(
            server_flags(Some(&json!({ "other": true }))),
            Ok(Vec::new())
        );
    }

    #[test]
    fn a_setting_that_is_no_list_of_strings_is_an_error() {
        assert!(server_flags(Some(&json!({ "ngserver_arguments": "--logVerbosity" }))).is_err());
        assert!(server_flags(Some(&json!({ "ngserver_arguments": [1] }))).is_err());
    }

    fn variable(name: &str, value: &str) -> (String, String) {
        (name.to_string(), value.to_string())
    }

    #[test]
    fn turning_template_project_scope_off_reaches_the_launcher_as_a_variable() {
        let settings = json!({ "template_project_scope": false, "ngserver_arguments": ["--logVerbosity", "verbose"] });
        assert_eq!(
            launcher_env(Some(&settings)),
            Ok(vec![variable("ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE", "0")])
        );
        assert_eq!(
            server_flags(Some(&settings)),
            Ok(vec!["--logVerbosity".to_string(), "verbose".to_string()])
        );
    }

    #[test]
    fn turning_template_edit_reuse_off_reaches_the_launcher_as_a_variable() {
        assert_eq!(
            launcher_env(Some(&json!({ "template_edit_reuse": false }))),
            Ok(vec![variable("ANGULAR_ZED_TEMPLATE_EDIT_REUSE", "0")])
        );
        assert_eq!(
            launcher_env(Some(
                &json!({ "template_edit_reuse": false, "template_project_scope": false })
            )),
            Ok(vec![
                variable("ANGULAR_ZED_TEMPLATE_PROJECT_SCOPE", "0"),
                variable("ANGULAR_ZED_TEMPLATE_EDIT_REUSE", "0"),
            ])
        );
    }

    #[test]
    fn the_launcher_reads_every_variable_that_a_setting_can_set() {
        for (_, variable, _) in LAUNCHER_SETTINGS {
            assert!(LAUNCHER.contains(&format!("\"{variable}\"")));
        }
    }

    #[test]
    fn the_launcher_gets_no_variable_for_a_setting_at_its_default() {
        assert_eq!(launcher_env(None), Ok(Vec::new()));
        assert_eq!(
            launcher_env(Some(
                &json!({ "ngserver_arguments": ["--forceStrictTemplates"] })
            )),
            Ok(Vec::new())
        );
        assert_eq!(
            launcher_env(Some(
                &json!({ "template_project_scope": true, "template_edit_reuse": true })
            )),
            Ok(Vec::new())
        );
    }

    #[test]
    fn a_launcher_setting_that_is_no_boolean_is_an_error() {
        assert!(launcher_env(Some(&json!({ "template_project_scope": "true" }))).is_err());
        assert!(launcher_env(Some(&json!({ "template_project_scope": 1 }))).is_err());
        assert!(launcher_env(Some(&json!({ "template_edit_reuse": "false" }))).is_err());
        assert!(launcher_env(Some(&json!({ "template_edit_reuse": 0 }))).is_err());
    }

    fn worktree(files: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let files: Vec<(String, String)> = files
            .iter()
            .map(|(name, text)| (name.to_string(), text.to_string()))
            .collect();
        move |path| {
            files
                .iter()
                .find(|(name, _)| name == path)
                .map(|(_, text)| text.clone())
        }
    }

    #[test]
    fn angular_json_alone_marks_angular() {
        assert!(is_angular(worktree(&[("angular.json", "{}")])));
    }

    #[test]
    fn package_json_dependency_marks_angular() {
        let package = r#"{"dependencies":{"@angular/core":"^22.0.0","rxjs":"~7.8.0"}}"#;
        assert!(is_angular(worktree(&[("package.json", package)])));
    }

    #[test]
    fn lockfile_entry_marks_angular_when_package_json_does_not() {
        let package = r#"{"dependencies":{"@acme/ui":"1.0.0"}}"#;
        let lock = "\"@angular/core@^22.0.0\":\n  version \"22.3.2\"\n";
        assert!(is_angular(worktree(&[
            ("package.json", package),
            ("yarn.lock", lock),
        ])));
    }

    #[test]
    fn plain_html_project_is_not_angular() {
        let package = r#"{"name":"site","devDependencies":{"typescript":"6.0.3","vite":"8.0.0"}}"#;
        assert!(!is_angular(worktree(&[
            ("package.json", package),
            ("index.html", "<!doctype html><title>site</title>"),
        ])));
    }
}
