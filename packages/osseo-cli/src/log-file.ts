import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultOsseoHome, defaultPublicConfigPath, legacyConfigPath, loadOsseoConfig } from "@osseo/core";

/*
 * Where the server writes its audit log: OSSEO_LOG_FILE, else `logFile` in the config file, else the home. The
 * commands that read the records must follow the same order, or they report "nothing happened" for a moved log.
 */
export async function configuredLogFile(agentHome: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const standard = path.join(agentHome, "logs", "osseo.jsonl");
  const home = os.homedir();
  const isDefaultHome = path.resolve(agentHome) === path.resolve(defaultOsseoHome(home));
  const publicConfig = defaultPublicConfigPath(home);
  const configPath = env.OSSEO_CONFIG ?? (!isDefaultHome ? path.join(agentHome, "config.json") : existsSync(publicConfig) ? publicConfig : legacyConfigPath(home));
  try {
    const config = await loadOsseoConfig({ env: { ...env, OSSEO_HOME: agentHome, OSSEO_CONFIG: configPath } });
    return config.logFile ?? standard;
  } catch {
    // A config the server would refuse too: whatever it logged before is in the standard place.
    return env.OSSEO_LOG_FILE ?? standard;
  }
}
