import {
  catalogTests,
  deviceTests,
  gatewayTests,
  storageTests,
} from '@sable/core/testing';
import {
  backupScenarios,
  fill,
  migrateAndStop,
  migrateWithoutRoom,
  stateAfterStop,
} from './backup';
import {
  expectRecovery,
  prepareDamagedDevice,
  recoverDeviceAndStop,
  recoveryScenarios,
  tryRecovery,
} from './browser-recovery';
import {
  changeCatalogAndStop,
  expectLocked,
  expectRepaired,
  expectSharedCatalog,
  shareCatalog,
  type CatalogStage,
} from './catalog';
import {
  createDeviceAndStop,
  deviceScenarios,
  holdDevice,
  openCatalogWorld,
  openTestDevice,
  takeNumbers,
} from './device';
import {
  backUpAndGetStuck,
  expectWholeBackup,
  expectWholeSave,
  halfSaveScenarios,
  markAndGetStuck,
  markedEntries,
  plainRows,
  plainWrites,
  saveAndGetStuck,
} from './half-saves';
import {
  campaignDatabases,
  lookAndStop,
  openingScenarios,
  openTogether,
  prepareTogether,
} from './opening';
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
  expectRecovery,
  prepareDamagedDevice,
  recoverDeviceAndStop,
  tryRecovery,
  changeCatalogAndStop: async (stage: CatalogStage, stopped: () => void) =>
    changeCatalogAndStop(await openCatalogWorld(), stage, stopped),
  expectLocked: async (stage: CatalogStage) =>
    expectLocked(await openCatalogWorld(), stage),
  expectRepaired: async (stage: CatalogStage) =>
    expectRepaired(await openCatalogWorld(), stage),
  shareCatalog: async () => shareCatalog(await openCatalogWorld()),
  expectSharedCatalog: async () => expectSharedCatalog(await openCatalogWorld()),
  async runShared(name: string): Promise<void> {
    const test = [...storageTests, ...gatewayTests].find((item) => item.name === name);
    if (test) return test.run(openTestDatabase);
    const catalogTest = catalogTests.find((item) => item.name === name);
    if (catalogTest) return catalogTest.run(await openCatalogWorld());
    const deviceTest = deviceTests.find((item) => item.name === name);
    if (!deviceTest) throw new Error(`no shared test is called ${name}`);
    await deviceTest.run(openTestDevice);
  },
  async runScenario(name: string): Promise<void> {
    const scenario =
      scenarios[name] ??
      backupScenarios[name] ??
      deviceScenarios[name] ??
      halfSaveScenarios[name] ??
      openingScenarios[name] ??
      recoveryScenarios[name];
    if (!scenario) throw new Error(`no scenario is called ${name}`);
    await scenario();
  },
  campaignDatabases,
  lookAndStop,
  openTogether,
  prepareTogether,
  backUpAndGetStuck,
  expectWholeBackup,
  expectWholeSave,
  markAndGetStuck,
  markedEntries,
  plainRows,
  plainWrites,
  saveAndGetStuck,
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
