((comment) @injection.content
  (#set! injection.language "comment"))

(script_element
  (raw_text) @injection.content
  (#set! injection.language "javascript"))

(style_element
  (raw_text) @injection.content
  (#set! injection.language "css"))

(attribute
  (attribute_name) @_attribute_name
  (#match? @_attribute_name "(?i)^style$")
  (quoted_attribute_value
    [
      (attribute_value)
      (entity)
    ]+ @injection.content)
  (#set! injection.language "css"))

(attribute
  (attribute_name) @_attribute_name
  (#match? @_attribute_name "(?i)^style$")
  [
    (attribute_value)
    (entity)
  ]+ @injection.content
  (#set! injection.language "css"))

(attribute
  (attribute_name) @_attribute_name
  (#match? @_attribute_name "(?i)^on[a-z]+$")
  (quoted_attribute_value
    [
      (attribute_value)
      (entity)
    ]+ @injection.content)
  (#set! injection.language "javascript"))

(attribute
  (attribute_name) @_attribute_name
  (#match? @_attribute_name "(?i)^on[a-z]+$")
  [
    (attribute_value)
    (entity)
  ]+ @injection.content
  (#set! injection.language "javascript"))
