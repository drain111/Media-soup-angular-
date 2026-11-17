import { IsString } from 'class-validator';

export class ResumeConsumerDto {
    @IsString()
    consumerId: string;
}
