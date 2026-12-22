import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { IpfsService } from './ipfs.service';
import { IpfsHealthService } from './ipfs-health.service';
import { IpfsEvidenceQuorumService } from './ipfs-evidence-quorum.service';
import { IpfsEvidenceQuorumController } from './ipfs-evidence-quorum.controller';
import { IpfsUploadPolicy } from './ipfs-upload.policy';
import { IpfsDocumentCacheService } from './ipfs-document-cache.service';
import { IpfsAvailabilityService } from './ipfs-availability.service';
import { MethodologyVersioningService } from './methodology-versioning.service';
import { MethodologyVersioningController } from './methodology-versioning.controller';
import { CertificationHashVerifierService } from './certification-hash-verifier.service';

@Module({
  imports: [ScheduleModule.forRoot()],
  controllers: [ProjectsController, MethodologyVersioningController, IpfsEvidenceQuorumController],
  providers: [
    ProjectsService,
    IpfsService,
    IpfsHealthService,
    IpfsEvidenceQuorumService,
    IpfsDocumentCacheService,
    IpfsAvailabilityService,
    MethodologyVersioningService,
    CertificationHashVerifierService,
    {
      provide: IpfsUploadPolicy,
      useFactory: () => new IpfsUploadPolicy(),
    },
  ],
  exports: [
    IpfsService,
    IpfsHealthService,
    IpfsEvidenceQuorumService,
    ProjectsService,
    IpfsDocumentCacheService,
    IpfsAvailabilityService,
    MethodologyVersioningService,
    CertificationHashVerifierService,
  ],
})
export class ProjectsModule {}
