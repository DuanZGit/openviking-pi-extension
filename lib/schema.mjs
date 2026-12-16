/**
 * Zero-dependency JSON Schema validator for OpenViking MCP tool arguments.
 */

function valueType(val) {
  if (val === null) return "null";
  if (Array.isArray(val)) return "array";
  if (typeof val === "number") return Number.isInteger(val) ? "integer" : "number";
  return typeof val;
}

function matchesType(val, expected) {
  const actual = valueType(val);
  if (Array.isArray(expected)) return expected.some((t) => matchesType(val, t));
  if (expected === "number") return actual === "number" || actual === "integer";
  return actual === expected;
}

function validateNode(val, schema, path, errors) {
  if (!schema || typeof schema !== "object") return;

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const ok = schema.anyOf.some((sub) => {
      const subErrs = [];
      validateNode(val, sub, path, subErrs);
      return subErrs.length === 0;
    });
    if (!ok) {
      errors.push(`${path}: does not match anyOf schema`);
      return;
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      const subErrs = [];
      validateNode(val, sub, path, subErrs);
      if (subErrs.length === 0) matches += 1;
    }
    if (matches !== 1) {
      errors.push(`${path}: must match exactly one schema in oneOf (matched ${matches})`);
      return;
    }
  }

  if (schema.const !== undefined && val !== schema.const) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
    return;
  }

  if (schema.type !== undefined && !matchesType(val, schema.type)) {
    errors.push(`${path}: expected ${Array.isArray(schema.type) ? schema.type.join("|") : schema.type}, got ${valueType(val)}`);
    return;
  }

  if (typeof val === "string") {
    if (Number.isFinite(schema.minLength) && val.length < schema.minLength) {
      errors.push(`${path}: string length ${val.length} < minLength ${schema.minLength}`);
    }
    if (Number.isFinite(schema.maxLength) && val.length > schema.maxLength) {
      errors.push(`${path}: string length ${val.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof val === "number") {
    if (Number.isFinite(schema.minimum) && val < schema.minimum) {
      errors.push(`${path}: ${val} < minimum ${schema.minimum}`);
    }
    if (Number.isFinite(schema.maximum) && val > schema.maximum) {
      errors.push(`${path}: ${val} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(val)) {
    if (Number.isFinite(schema.minItems) && val.length < schema.minItems) {
      errors.push(`${path}: array length ${val.length} < minItems ${schema.minItems}`);
    }
    if (Number.isFinite(schema.maxItems) && val.length > schema.maxItems) {
      errors.push(`${path}: array length ${val.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < val.length; i++) {
        validateNode(val[i], schema.items, `${path}[${i}]`, errors);
      }
    }
    return;
  }

  if (val && typeof val === "object") {
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (val[req] === undefined) {
          errors.push(`${path}.${req}: is required`);
        }
      }
    }
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue;
      if (props && Object.prototype.hasOwnProperty.call(props, k)) {
        validateNode(v, props[k], `${path}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${k}: additional property not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateNode(v, schema.additionalProperties, `${path}.${k}`, errors);
      }
    }
  }
}

export function compileValidator(schema) {
  return function validate(args) {
    const target = args === undefined ? {} : args;
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      return { valid: false, errorMessage: "arguments must be an object" };
    }
    const errors = [];
    validateNode(target, schema, "args", errors);
    return errors.length === 0
      ? { valid: true }
      : { valid: false, errorMessage: errors.join("; ") };
  };
}
