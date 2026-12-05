import { IsDateString, IsOptional } from 'class-validator';

export class SubmitDeliverableDto {
  @IsOptional()
  @IsDateString({}, { message: 'response_date debe tener formato YYYY-MM-DD' })
  response_date?: string;
}
