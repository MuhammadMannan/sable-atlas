import { gatewayTests, storageTests } from '@sable/core/testing';
import {
  backupScenarios,
  fill,
  migrateAndStop,
  migrateWithoutRoom,
  stateAfterStop,
} from './backup';
import {
  fillStorage,
  openTestDatabase,
  prepare,
  savedEdits,
  saveEdits,
  scenarios,
} from './scenarios';

const page = {
  async runShared(name: string): Promise<void> {
    const test = [...storageTests, ...gatewayTests].find((item) => item.name === name);
    if (!test) throw new Error(`no shared test is called ${name}`);
    await test.run(openTestDatabase);
  },
  async runScenario(name: string): Promise<void> {
    const scenario = scenarios[name] ?? backupScenarios[name];
    if (!scenario) throw new Error(`no scenario is called ${name}`);
    await scenario();
  },
  fillStorage,
  fill,
  migrateAndStop,
  migrateWithoutRoom,
  prepare,
  savedEdits,
  saveEdits,
  stateAfterStop,
};

export type StoragePage = typeof page;
Object.assign(window, { storagePage: page });
