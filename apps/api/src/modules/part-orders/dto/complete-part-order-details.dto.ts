import { IsDate, IsOptional, IsString } from "class-validator";
import { Type } from "class-transformer";
import { IsNotFutureDay } from "../../../common/sale-date";

export class CompletePartOrderDetailsDto {
  @IsString()
  @IsOptional()
  customerName?: string;

  @IsString()
  @IsOptional()
  customerPhone?: string;

  @IsString()
  @IsOptional()
  customerAddress?: string;

  /** Corrected date of sale (staff only) */
  @IsOptional()
  @IsDate()
  @IsNotFutureDay()
  @Type(() => Date)
  saleDate?: Date;
}
