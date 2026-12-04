import type { VisionSidecarStatus } from '../../shared/index.ts';

export function formatVisionSidecarStatusLabel(status: VisionSidecarStatus | null): string {
  if (!status) {
    return 'Checking…';
  }
  switch (status.status) {
    case 'ready':
      if (status.gpuName) {
        return `Ready — ${status.gpuName}`;
      }
      return status.cudaAvailable ? 'Ready — CUDA' : 'Ready — CPU';
    case 'idle':
      return 'Idle';
    case 'not_installed':
      return 'Not installed';
    case 'starting':
      return 'Starting…';
    case 'error':
      return 'Error';
  }
}

export function getVisionSidecarBadgeClass(status: VisionSidecarStatus['status'] | null): string {
  switch (status) {
    case 'ready':
      return 'border-emerald-200 bg-emerald-50 text-emerald-800';
    case 'idle':
      return 'border-slate-200 bg-slate-100 text-slate-700';
    case 'starting':
      return 'border-blue-200 bg-blue-50 text-blue-800';
    case 'not_installed':
      return 'border-amber-200 bg-amber-50 text-amber-800';
    case 'error':
      return 'border-red-200 bg-red-50 text-red-700';
    default:
      return 'border-slate-200 bg-slate-100 text-slate-600';
  }
}
