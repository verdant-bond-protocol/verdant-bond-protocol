import { Module } from '@nestjs/common';
import { AuthorizationService } from './authorization.service';
import { AuthorizationsController } from './authorizations.controller';
import { CapabilityGuard } from './capability.guard';

@Module({
  controllers: [AuthorizationsController],
  providers: [AuthorizationService, CapabilityGuard],
  exports: [AuthorizationService, CapabilityGuard],
})
export class AuthorizationsModule {}
