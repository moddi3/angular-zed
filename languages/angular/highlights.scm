; Zed colors each position with the last capture that covers it, so a later
; pattern beats an earlier one on the same node and a child beats its parent.

(tag_name) @tag

(doctype) @tag.doctype

(attribute_name) @attribute

[
  "\""
  "'"
  "\"\""
  (attribute_value)
] @string

(comment) @comment

(entity) @string.special

"=" @punctuation.delimiter

[
  "<"
  ">"
  "<!"
  "</"
  "/>"
] @punctuation.bracket

(identifier) @variable

(member_expression
  property: (identifier) @property)

(pair
  key: (identifier) @property)

(call_expression
  function: (identifier) @function)

(call_expression
  function: (member_expression
    property: (identifier) @function))

(pipe_call
  name: (identifier) @function)

(structural_assignment
  name: (identifier) @property
  value: (_)
  !operator)

(string) @string

(template_string) @string

(number) @number

(unit) @number

(regular_expression
  [
    "/"
    (regular_expression_pattern)
    (regular_expression_flags)
  ] @string.regex)

((identifier) @boolean
  (#any-of? @boolean "true" "false"))

((identifier) @constant.builtin
  (#any-of? @constant.builtin "null" "undefined"))

((identifier) @variable.special
  (#any-of? @variable.special "this" "$event" "$any" "$implicit" "$index" "$first" "$last" "$even" "$odd" "$count" "$error" "$reset"))

[
  "("
  ")"
  "["
  "]"
  "{"
  "}"
  "[("
  ")]"
  "[@"
  "(@"
] @punctuation.bracket

[
  ","
  "."
  ":"
  ";"
  "?."
] @punctuation.delimiter

[
  "{{"
  "}}"
] @punctuation.special

(template_substitution
  [
    "${"
    "}"
  ] @punctuation.special)

(binary_expression
  operator: _ @operator)

[
  (unary_operator)
  (ternary_operator)
  (conditional_operator)
  (coalescing_operator)
  (pipe_operator)
  "=>"
  "..."
] @operator

(unary_operator
  [
    "typeof"
    "void"
  ] @keyword)

(update_expression
  operator: _ @operator)

(non_null_expression
  "!" @operator)

(_
  "+" @operator)

(assignment_expression
  "=" @operator)

(structural_assignment
  operator: "=" @operator)

[
  "in"
  "instanceof"
] @keyword

[
  "@"
  (control_keyword)
  (special_keyword)
  (prefetch_keyword)
  (hydrate_keyword)
  (icu_clause)
] @keyword

(structural_assignment
  operator: (identifier) @keyword)

(defer_trigger_condition
  (special_keyword) @_on
  (#eq? @_on "on")
  trigger: [
    (identifier) @keyword
    (call_expression
      function: (identifier) @keyword)
  ])

(icu_category) @constant

[
  "bind-"
  "bindon-"
  "on-"
  "bind-@"
  "on-@"
] @punctuation.special

(structural_directive
  "*" @punctuation.special
  (identifier) @attribute)

(binding_name
  (identifier) @attribute)

(binding_name
  (member_expression
    [
      (identifier)
      (style_unit)
    ] @attribute))

(binding_name
  (member_expression
    (member_expression
      [
        (identifier)
        (style_unit)
      ] @attribute)))

(binding_name
  (member_expression
    (member_expression
      (member_expression
        [
          (identifier)
          (style_unit)
        ] @attribute))))

(class_binding
  [
    (identifier)
    (class_name)
  ] @attribute)
