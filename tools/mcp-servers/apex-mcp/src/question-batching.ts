/**
 * 1:1 TypeScript port of `tools/scripts/validate_question_batching.py`.
 * Validates native `ask_user` payloads and applicability contexts without filesystem access.
 */

const FIELD_TYPES = new Set(["string", "number", "integer", "boolean", "array"]);
const FORM_FIELDS = new Set(["type", "title", "description", "enum", "enumNames", "oneOf", "items", "default"]);
const ALLOWED_KINDS = new Set(["input", "follow_up", "approval", "disposition"]);
const COMPANION_RE = /[_-](?:notes?|guidance|clarification)$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameKeys(obj: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(obj);
  return keys.length === expected.length && expected.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function checkChoices(value: unknown, name: string): void {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string")) {
    throw new Error(`question '${name}' requires nonempty string choices`);
  }
}

function checkLabeledChoices(value: unknown, name: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`question '${name}' requires labeled choices`);
  }
  for (const item of value) {
    if (
      !isPlainObject(item) ||
      !sameKeys(item, ["const", "title"]) ||
      typeof item.const !== "string" ||
      typeof item.title !== "string" ||
      item.title.trim() === ""
    ) {
      throw new Error(`question '${name}' requires string const/title choices`);
    }
  }
}

function validateExample(example: unknown, checkCompanions: boolean): void {
  if (!isPlainObject(example)) {
    throw new Error("form must be an object");
  }
  if ("questions" in example) {
    throw new Error("retired questions array; use requestedSchema.properties");
  }
  const message = example.message;
  const schema = example.requestedSchema;
  if (typeof message !== "string" || message.trim() === "") {
    throw new Error("message and requestedSchema are required");
  }
  if (!isPlainObject(schema)) {
    if (schema === undefined || schema === null) {
      throw new Error("message and requestedSchema are required");
    }
    throw new Error(
      `requestedSchema must be an object { properties: { ... } }, got ${Array.isArray(schema) ? "array" : typeof schema}`,
    );
  }
  if (!sameKeys(schema, ["properties"])) {
    throw new Error("native requestedSchema supports only properties; validate additional constraints separately");
  }
  const properties = schema.properties;
  if (!isPlainObject(properties) || Object.keys(properties).length === 0) {
    throw new Error("requestedSchema.properties must contain questions");
  }

  const titles = new Map<string, string>();
  for (const [name, field] of Object.entries(properties)) {
    if (!isPlainObject(field) || typeof field.type !== "string" || !FIELD_TYPES.has(field.type)) {
      throw new Error(`question '${name}' requires a supported JSON Schema type`);
    }
    const unsupported = Object.keys(field).filter((k) => !FORM_FIELDS.has(k)).sort();
    if (unsupported.length > 0) {
      throw new Error(`question '${name}' has unsupported native form fields: ${unsupported.join(", ")}`);
    }
    if (typeof field.title !== "string" || field.title.trim() === "") {
      throw new Error(`question '${name}' requires a title`);
    }
    const normalizedTitle = field.title.toLowerCase().trim().replace(/\s+/g, " ");
    const prev = titles.get(normalizedTitle);
    if (prev !== undefined) {
      throw new Error(`duplicate question title for '${prev}' and '${name}'; use finding-specific titles`);
    }
    titles.set(normalizedTitle, name);

    if (field.type === "array") {
      if (!isPlainObject(field.items)) {
        throw new Error(`array question '${name}' requires items`);
      }
      const items = field.items;
      const itemKeys = Object.keys(items).filter((k) => !["type", "enum", "anyOf"].includes(k));
      if (itemKeys.length > 0 || items.type !== "string") {
        throw new Error(`array question '${name}' items supports string enum or anyOf`);
      }
      const hasEnum = "enum" in items;
      const hasAnyOf = "anyOf" in items;
      if (hasEnum === hasAnyOf) {
        throw new Error(`array question '${name}' requires exactly one choice format`);
      }
      if (hasEnum) checkChoices(items.enum, name);
      else checkLabeledChoices(items.anyOf, name);
    } else if ("items" in field) {
      throw new Error(`question '${name}' items is only supported for arrays`);
    }

    if ("enum" in field) {
      if (field.type !== "string" || "oneOf" in field) {
        throw new Error(`question '${name}' requires one string choice format`);
      }
      checkChoices(field.enum, name);
    }
    if ("enumNames" in field) {
      if (
        !("enum" in field) ||
        !Array.isArray(field.enumNames) ||
        !Array.isArray(field.enum) ||
        field.enumNames.length !== field.enum.length ||
        !field.enumNames.every((label) => typeof label === "string")
      ) {
        throw new Error(`question '${name}' enumNames must match its enum choices`);
      }
    }
    if ("oneOf" in field) {
      if (field.type !== "string") {
        throw new Error(`question '${name}' oneOf is only supported for strings`);
      }
      checkLabeledChoices(field.oneOf, name);
    }
  }

  for (const name of Object.keys(properties)) {
    const base = name.replace(COMPANION_RE, "");
    if (checkCompanions && base !== name && base in properties) {
      throw new Error(
        `question '${name}' is a redundant companion to '${base}'; capture custom guidance in the original field and ask only triggered follow-ups separately`,
      );
    }
  }
}

function isSupplied(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

function deepEqualPrimitiveOrValue(a: unknown, b: unknown): boolean {
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqualPrimitiveOrValue(v, b[i]));
  }
  return a === b;
}

export function validateQuestionPayload(
  form: unknown,
  context: unknown = null,
  options: { requireContext?: boolean } = {},
): string[] {
  const { requireContext = false } = options;
  try {
    if (isPlainObject(form) && !sameKeys(form, ["message", "requestedSchema"])) {
      throw new Error("native ask_user payload supports only message and requestedSchema");
    }
    validateExample(form, context === null || context === undefined);
    if (context === null || context === undefined) {
      if (requireContext) {
        throw new Error("applicability context is required before display or delegated return");
      }
      return [];
    }
    if (!isPlainObject(context) || !sameKeys(context, ["answers", "fields"])) {
      throw new Error("context requires only answers and fields");
    }
    const { answers, fields } = context;
    if (!isPlainObject(answers) || !isPlainObject(fields)) {
      throw new Error("context answers and fields must be objects");
    }
    const properties = (form as { requestedSchema: { properties: Record<string, Record<string, unknown>> } })
      .requestedSchema.properties;
    const propKeys = Object.keys(properties).sort();
    const fieldKeys = Object.keys(fields).sort();
    if (propKeys.length !== fieldKeys.length || !propKeys.every((k, i) => k === fieldKeys[i])) {
      throw new Error("context must map every displayed field exactly once");
    }

    const seen = new Set<string>();
    for (const [name, metadata] of Object.entries(fields)) {
      if (!isPlainObject(metadata)) {
        throw new Error(`question '${name}' requires explicit input_id, kind and optional when`);
      }
      const extraMeta = Object.keys(metadata).filter((k) => !["input_id", "kind", "when"].includes(k));
      if (extraMeta.length > 0) {
        throw new Error(`question '${name}' requires explicit input_id, kind and optional when`);
      }
      const inputId = metadata.input_id;
      const kind = metadata.kind;
      if (typeof inputId !== "string" || inputId.trim() === "" || typeof kind !== "string" || !ALLOWED_KINDS.has(kind)) {
        throw new Error(`question '${name}' has missing or ambiguous applicability context`);
      }
      if (seen.has(inputId)) {
        throw new Error(`question '${name}' duplicates material input '${inputId}'`);
      }
      seen.add(inputId);
      if (isSupplied(answers[inputId])) {
        throw new Error(`question '${name}' is already answered; reuse the captured answer`);
      }
      if ((kind === "approval" || kind === "disposition") && "default" in properties[name]) {
        throw new Error(`question '${name}' cannot preselect approval or disposition`);
      }
      const trigger = metadata.when;
      if (kind === "follow_up" && trigger === undefined) {
        throw new Error(`question '${name}' requires a captured follow-up trigger`);
      }
      if (trigger !== undefined && trigger !== null) {
        if (!isPlainObject(trigger) || !sameKeys(trigger, ["input_id", "equals"])) {
          throw new Error(`question '${name}' requires an explicit input_id/equals trigger`);
        }
        const parent = trigger.input_id;
        if (typeof parent !== "string" || parent === inputId || !(parent in answers)) {
          throw new Error(`question '${name}' has no captured prerequisite answer`);
        }
        const actual = answers[parent];
        const expected = trigger.equals;
        if (!isSupplied(expected) || !deepEqualPrimitiveOrValue(actual, expected)) {
          throw new Error(`question '${name}' follow-up condition was not triggered`);
        }
      }
    }
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  return [];
}
