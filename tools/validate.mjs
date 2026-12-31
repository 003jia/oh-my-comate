/**
 * Validate tool arguments against a JSON-schema-shaped inputSchema.
 * @param {Object} schema Schema with properties and required fields.
 * @param {Object} args Caller-supplied arguments.
 * @throws {Error} Missing, unknown or mistyped parameters.
 */
export function validate({properties, required}, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)
        || required.some(key => !Object.hasOwn(args, key))) {
        throw new Error(`Required fields: ${required.join(', ')}`);
    }
    for (const [key, value] of Object.entries(args)) {
        if (!Object.hasOwn(properties, key)) {
            throw new Error(`Unknown parameter: ${key}`);
        }
        const {type, minimum, maximum, minLength} = properties[key];
        const valid = type === 'integer'
            ? Number.isSafeInteger(value) && value >= minimum && (maximum === undefined || value <= maximum)
            : typeof value === type && (minLength === undefined || value.length >= minLength);
        if (!valid) {
            throw new Error(`Invalid parameter: ${key}`);
        }
    }
}
