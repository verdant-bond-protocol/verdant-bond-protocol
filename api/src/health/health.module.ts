import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { RedisHealthIndicator } from './indicators/redis.health-indicator';
import { VersionHealthIndicator } from './indicators/version.health-indicator';
import { SorobanRpcHealthIndicator } from './indicators/soroban-rpc.health-indicator';

@Module({
  controllers: [HealthController],
  providers: [HealthService, RedisHealthIndicator, VersionHealthIndicator, SorobanRpcHealthIndicator],
  exports: [HealthService],
})
export class HealthModule {}
