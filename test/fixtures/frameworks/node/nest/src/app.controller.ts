import { Controller, Get, Header } from '@nestjs/common';
// biome-ignore lint/style/useImportType: Nest gets the class of the service from the compiled import
import { APP, AppService } from './app.service.js';

@Controller()
export class AppController {
  constructor(private readonly service: AppService) {}

  @Get('checkout')
  @Header('x-app', APP)
  checkout() {
    return this.service.checkout();
  }
}
