import { IsBoolean, IsString } from 'class-validator';

export class PauseResumeDto {
    @IsString()
    producerId: string;

    @IsBoolean()
    paused: boolean;
}
