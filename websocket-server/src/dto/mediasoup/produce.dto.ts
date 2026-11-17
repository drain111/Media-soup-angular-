import { IsEnum, IsObject, IsOptional, IsString } from 'class-validator';

export class ProduceDto {
    @IsString()
    transportId: string;

    @IsEnum(['audio', 'video'])
    kind: 'audio' | 'video';

    @IsObject()
    rtpParameters: object;

    @IsOptional()
    @IsObject()
    appData?: object;
}
