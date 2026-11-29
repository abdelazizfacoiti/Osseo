import type { DependencyCheckResult, DependencyKind } from "@osseo/core";
export interface DesktopEntry {
    appId: string;
    displayName: string;
    exec?: string;
    command?: string;
    desktopEntryPath: string;
    noDisplay: boolean;
    hidden: boolean;
}
export interface LinuxLookupContext {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
}
export declare function isExecutable(filePath: string): Promise<boolean>;
export declare function clearCommandPathCache(): void;
/** The name as typed, then with each PATHEXT extension when it has none. */
export declare function windowsCommandNames(command: string, env: NodeJS.ProcessEnv | undefined): string[];
export declare function findCommandPath(command: string, context?: LinuxLookupContext): Promise<string | undefined>;
export declare function desktopEntryDirs(context?: LinuxLookupContext): string[];
export declare function parseDesktopExec(exec: string): string[];
export declare function listDesktopEntries(context?: LinuxLookupContext): Promise<DesktopEntry[]>;
export declare function checkLinuxDependency(input: {
    name: string;
    kind?: DependencyKind;
}, context?: LinuxLookupContext): Promise<DependencyCheckResult>;
//# sourceMappingURL=dependencies.d.ts.map