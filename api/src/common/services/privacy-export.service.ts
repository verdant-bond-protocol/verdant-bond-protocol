import { Injectable, ForbiddenException } from '@nestjs/common';

export interface ExportableProject {
  id: number;
  name: string;
  status: string;
  methodology: string;
  country: string;
  metadataIpfsHash: string;
  ownerAddress: string;
  totalAreaHa: number;
  carbonSequestrationEstimate: number;
  createdAt: string;
}

export type ProjectExportField =
  | 'id'
  | 'name'
  | 'status'
  | 'methodology'
  | 'country'
  | 'totalAreaHa'
  | 'carbonSequestrationEstimate'
  | 'ownerAddress'
  | 'metadataIpfsHash'
  | 'createdAt';

const PUBLIC_FIELDS: ProjectExportField[] = [
  'id',
  'name',
  'status',
  'methodology',
  'country',
  'totalAreaHa',
  'carbonSequestrationEstimate',
];

const OWNER_ONLY_FIELDS: ProjectExportField[] = ['ownerAddress', 'metadataIpfsHash', 'createdAt'];

@Injectable()
export class PrivacyExportService {
  allowedFields(viewerAddress: string, ownerAddress: string): ProjectExportField[] {
    return viewerAddress === ownerAddress ? [...PUBLIC_FIELDS, ...OWNER_ONLY_FIELDS] : [...PUBLIC_FIELDS];
  }

  exportProject(project: ExportableProject, viewerAddress: string, requestedFields?: ProjectExportField[]) {
    if (!viewerAddress) throw new ForbiddenException('Authenticated wallet required');
    const allowed = this.allowedFields(viewerAddress, project.ownerAddress);
    const selected = (requestedFields?.length ? requestedFields : allowed).filter((f): f is ProjectExportField => allowed.includes(f));
    const out: Partial<Record<ProjectExportField, unknown>> = {};
    for (const field of selected) out[field] = project[field];
    return out;
  }
}
