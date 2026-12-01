import { BadRequestException, type PipeTransform } from '@nestjs/common';
import { type ZodType, type infer as ZodInfer } from 'zod';
/**
 * Validates a single handler argument against a Zod schema and returns the
 * parsed (sanitized + shaped) value.
 *
 * Shared by the HTTP and websocket servers so the per-argument Zod behaviour
 * lives in one place instead of drifting. The Zod schema is the source of
 * truth: it both rejects invalid payloads and produces the clean value we use.
 *
 * Applied per-argument with `new ZodValidationPipe(schema)` on an argument
 * whose reflected metatype is a plain object, so Nest's global class-based
 * ValidationPipe skips it and this pipe is authoritative.
 */
export class ZodValidationPipe<S extends ZodType> implements PipeTransform<unknown, ZodInfer<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): ZodInfer<S> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException(
        'Validation failed: ' + result.error.issues.map((i) => i.message).join('; '),
      );
    }
    return result.data;
  }
}
