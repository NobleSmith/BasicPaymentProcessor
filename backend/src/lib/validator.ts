/**
 * @file AJV schema validation helpers. The checkout route imports
 * {@link validateCheckout} to ensure incoming payloads comply with the schema
 * defined in {@link ../../spec.json}.
 */

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import spec from '../config/spec.js';

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

const schema = (spec as any).schema.CheckoutFormSubmissionV2;

/**
 * Validates checkout submissions against the compiled schema, returning AJV's
 * boolean result while exposing detailed errors.
 */
export const validateCheckout = ajv.compile(schema);
