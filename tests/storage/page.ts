import { deviceTests, gatewayTests, storageTests } from '@sable/core/testing';
import {
  backupScenarios,
  fill,
  migrateAndStop,
  migrateWithoutRoom,
  stateAfterStop,
} from './backup';
import {
  createDeviceAndStop,
  deviceScenarios,
  holdDevice,
  openTestDevice,
  takeNumbers,
} from './device';
import {
  fillStorage,
  openTestDatabase,
  prepare,
  savedEdits,
  saveEdits,
  scenarios,
} from './scenarios';

const page = {
  createDeviceAndStop,
  holdDevice,
  takeNumbers,
  async runShared(name: string): Promise<void> {
    const test = [...storageTests, ...gatewayTests].find((item) => item.name === name);
    if (test) return test.run(openTestDatabase);
    const deviceTest = deviceTests.find((item) => item.name === name);
    if (!deviceTest) throw new Error(`no shared test is called ${name}`);
    await deviceTest.run(openTestDevice);
  },
  async runScenario(name: string): Promise<void> {
    const scenario = scenarios[name] ?? backupScenarios[name] ?? deviceScenarios[name];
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
