; Zed colors each position with the last capture that covers it, so a later
; pattern beats an earlier one on the same node and a child beats its parent.

(tag_name) @tag

(erroneous_end_tag_name) @tag

(doctype) @tag.doctype

(processing_instruction) @tag.doctype

(attribute_name) @attribute

[
  "\""
  "'"
  "\"\""
  (attribute_value)
] @string

(cdata) @string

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

(call_expression
  function: (identifier) @function)

(call_expression
  function: (non_null_expression
    (identifier) @function))

(pipe_call
  name: (identifier) @function)

(structural_assignment
  name: (identifier) @property
  value: (_)
  !operator)

(string) @string

(template_string) @string

(escape_sequence) @string.escape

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

(member_expression
  property: (identifier) @property)

(pair
  key: (identifier) @property)

(call_expression
  function: (member_expression
    property: (identifier) @function))

(call_expression
  function: (non_null_expression
    (member_expression
      property: (identifier) @function)))

(for_declaration
  name: (identifier) @constant)

(let_statement
  (assignment_expression
    name: (identifier) @constant))

(if_reference
  (identifier) @constant)

(arrow_function
  parameters: [
    (identifier) @variable.parameter
    (arrow_function_parameters
      (identifier) @variable.parameter)
  ])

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

(animation_binding
  "@" @punctuation.special)

(binding_name
  [
    (identifier)
    (style_unit)
  ] @attribute)

(class_binding
  [
    (identifier)
    (class_name)
  ] @attribute)

(tagged_template
  tag: (identifier) @function)

(tagged_template
  tag: (member_expression
    property: (identifier) @function))
