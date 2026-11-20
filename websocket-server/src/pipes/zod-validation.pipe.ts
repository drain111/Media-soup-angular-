import { BadRequestException, PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

/**
 * Validates a single argument against a Zod schema and returns the parsed
 * (sanitized + shaped) value. Applied per-argument with @UsePipes so it never
 * touches the mediasoup @MessageBody() dtos. The Zod schema is the source of
 * truth: it both rejects invalid payloads and produces the clean value we use.
 */
export class ZodValidationPipe implements PipeTransform<unknown, ReturnType<ZodType['parse']>> {
  constructor(private readonly schema: ZodType) {}

  transform(value: unknown) {
    console.log(value);
    const result = this.schema.safeParse(value);
    if (!result.success) {
          console.log("did not succeed");

      throw new BadRequestException(
        'Validation failed: ' + result.error.issues.map((i) => i.message).join('; '),
      );
    }
              console.log("succeed");

    return result.data;
  }
}
