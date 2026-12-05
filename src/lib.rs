use std::{env, fs, io, path::Path};
use zed_extension_api::{
    self as zed, LanguageServerId, LanguageServerInstallationStatus, Result, Worktree,
};

const SERVER_PACKAGE: &str = "@angular/language-server";
const SERVER_VERSION: &str = "22.3.2";
const LAUNCHER: &str = include_str!("../launcher/launcher.mjs");

// A worktree is Angular when one of these root files contains its needle.
// The empty needle makes any `angular.json` count.
const ANGULAR_MARKERS: [(&str, &str); 6] = [
    ("angular.json", ""),
    ("package.json", "@angular/core"),
    ("package-lock.json", "@angular/core"),
    ("pnpm-lock.yaml", "@angular/core"),
    ("yarn.lock", "@angular/core"),
    ("bun.lock", "@angular/core"),
];

fn is_angular(read: impl Fn(&str) -> Option<String>) -> bool {
    ANGULAR_MARKERS
        .iter()
        .any(|(file, needle)| read(file).is_some_and(|text| text.contains(needle)))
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
        let args = if is_angular(|file| worktree.read_text_file(file).ok()) {
            install_server(id)?;
            vec![
                launcher,
                worktree.root_path(),
                work_dir.to_string_lossy().into_owned(),
            ]
        } else {
            vec![launcher, "--idle".to_string()]
        };
        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args,
            env: Default::default(),
        })
    }
}

zed::register_extension!(AngularExtension);

#[cfg(test)]
mod tests {
    use super::is_angular;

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
