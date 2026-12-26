import type { ReactElement } from 'react';
import type { PluginIcon } from '../../../shared/plugin-sdk.js';

export interface ToolboxIconProps {
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

export function ToolboxEmblemIcon({ size = 18, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M8.5 7V5.4C8.5 4.63 9.13 4 9.9 4h4.2c.77 0 1.4.63 1.4 1.4V7" />
      <rect x="3.5" y="7" width="17" height="13" rx="3" />
      <path d="M3.5 12h17" />
      <rect x="10.2" y="10.5" width="3.6" height="3" rx="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ToolboxHomeIcon({ size = 16, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="7.5" height="9" rx="2" />
      <rect x="13" y="3.5" width="7.5" height="5.5" rx="2" />
      <rect x="13" y="11" width="7.5" height="9.5" rx="2" />
      <rect x="3.5" y="14.5" width="7.5" height="6" rx="2" />
    </svg>
  );
}

export function PostExporterIcon({ size = 18, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 4v9.5" />
      <path d="M8.5 10.5 12 14l3.5-3.5" />
      <path d="M4.5 15.2v2.6A2.2 2.2 0 0 0 6.7 20h10.6a2.2 2.2 0 0 0 2.2-2.2v-2.6" />
      <path d="M7.5 17h9" />
    </svg>
  );
}

export function ChromeOcrIcon({ size = 18, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8" />
      <path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8" />
      <path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16" />
      <path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
      <path d="M8 9.2h8" />
      <path d="M8 12.2h6" />
      <path d="M8 15.2h4" />
    </svg>
  );
}

export function PluginRegistryIcon({ size = 16, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M9.5 4.5v3.5" />
      <path d="M14.5 4.5v3.5" />
      <path d="M7 8h10v3.2a5 5 0 0 1-10 0V8Z" />
      <path d="M12 16.2V20" />
    </svg>
  );
}

export function ExternalPluginIcon({ size = 16, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="m12 3.5 7.5 4.3v8.4L12 20.5l-7.5-4.3V7.8L12 3.5Z" />
      <path d="M12 12.1 19.5 7.8" />
      <path d="M12 12.1v8.4" />
      <path d="M12 12.1 4.5 7.8" />
    </svg>
  );
}

export function ReturnWorkbenchIcon({ size = 15, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="m10 17-5-5 5-5" />
      <path d="M5 12h11a3 3 0 0 1 3 3v3" />
    </svg>
  );
}

export function AiStudioIcon({ size = 20, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 3.2 14.3 9l5.7 2.2-5.7 2.3L12 19.3l-2.3-5.8L4 11.2 9.7 9 12 3.2Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="18.2" cy="5.8" r="1.4" fill="currentColor" />
    </svg>
  );
}

export function NotebookLmIcon({ size = 20, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <rect x="4" y="3" width="16" height="18" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 8h8M8 12h5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="15.5" cy="15.5" r="2.4" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M15.5 13.3v2.2l1.4 0.9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function VideoFramesIcon({ size = 18, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M8 4.5v15M16 4.5v15M3 10h5M16 10h5M3 14h5M16 14h5" />
      <path d="m11 9.8 3.2 2.2-3.2 2.2V9.8Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function FrameClassifierIcon({ size = 18, className }: ToolboxIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <path d="M17 13.5v7M13.5 17h7" />
    </svg>
  );
}

export function resolveToolboxPluginIcon(
  pluginId: string,
  manifestIcon: PluginIcon,
  props?: ToolboxIconProps,
): ReactElement {
  if (pluginId === 'colab-video-frames') {
    return <VideoFramesIcon {...props} />;
  }
  if (pluginId === 'ai-studio-frame-classifier') {
    return <FrameClassifierIcon {...props} />;
  }
  if (pluginId === 'post-exporter' || manifestIcon === 'download' || manifestIcon === 'table') {
    return <PostExporterIcon {...props} />;
  }
  if (pluginId === 'chrome-ocr-translate' || manifestIcon === 'scan-text') {
    return <ChromeOcrIcon {...props} />;
  }
  if (pluginId === 'ai-studio-workbench' || manifestIcon === 'sparkles') {
    return <AiStudioIcon {...props} />;
  }
  if (pluginId === 'notebooklm-transcriber' || manifestIcon === 'globe') {
    return <NotebookLmIcon {...props} />;
  }
  if (manifestIcon === 'wrench' || manifestIcon === 'puzzle') {
    return <PluginRegistryIcon {...props} />;
  }
  return <ExternalPluginIcon {...props} />;
}
