import { type VisionGroundingResult, type VisionMode, type VisionTextGroup, type VisionTextItem } from "@osseo/core";
export interface TesseractRunResult {
    exitCode: number | null;
    stdout: string;
    timedOut: boolean;
    truncated: boolean;
}
export interface LinuxVisionContext {
    env?: NodeJS.ProcessEnv;
    tesseractPath?: string;
    run?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<TesseractRunResult>;
}
export declare function parseTesseractTsv(tsv: string, maxItems?: number): {
    width: number;
    height: number;
    items: VisionTextItem[];
    groups: VisionTextGroup[];
    redactionCounts: Record<string, number>;
    truncated: boolean;
};
export declare function clearVisionOcrCache(): void;
export declare function analyzeLinuxImage(input: {
    imagePath: string;
    source: "osseo_screenshot" | "osseo_output";
    basename: string;
    mode: VisionMode;
    maxItems: number;
}, context?: LinuxVisionContext): Promise<VisionGroundingResult>;
//# sourceMappingURL=vision.d.ts.map