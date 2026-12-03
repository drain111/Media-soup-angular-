import { IsString } from 'class-validator';

export class CloseProducerDto {
    @IsString()
    producerId: string;
}
