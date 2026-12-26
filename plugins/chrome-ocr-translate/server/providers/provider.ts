import type {
  OcrOutcomeKind,
  OcrResultStatus,
  PluginBrowserSessionHandle,
  ProviderId,
} from '../types.js';

export interface ProviderOcrItem {
  readonly source: string;
  readonly tempFilePath: string;
  readonly contentHash: string;
}

export interface ProviderOcrInput {
  readonly session: PluginBrowserSessionHandle;
  readonly items: readonly ProviderOcrItem[];
  readonly sourceLang: string;
  readonly targetLang: string;
  readonly skipTranslation?: boolean;
  readonly onTrace?: (event: string, data?: Record<string, unknown>) => void;
}

export interface ProviderOcrOutputItem {
  readonly source: string;
  readonly status: OcrResultStatus;
  readonly outcomeKind?: OcrOutcomeKind;
  readonly ocrText: string;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly error?: string;
}

export interface ProviderTextInput {
  readonly session: PluginBrowserSessionHandle;
  readonly texts: readonly string[];
  readonly sourceLang: string;
  readonly targetLang: string;
}

export interface ProviderTextOutputItem {
  readonly sourceText: string;
  readonly status: OcrResultStatus;
  readonly translatedText: string;
  readonly detectedLang: string;
  readonly error?: string;
}

export interface OcrTranslateProvider {
  readonly id: ProviderId;
  readonly name: string;
  readonly supportsTextTranslate: boolean;
  buildInitialOcrUrl(sourceLang: string, targetLang: string): string;
  buildInitialTextUrl(sourceLang: string, targetLang: string): string;
  ocrImages(input: ProviderOcrInput): Promise<ProviderOcrOutputItem[]>;
  translateTexts(input: ProviderTextInput): Promise<ProviderTextOutputItem[]>;
}
