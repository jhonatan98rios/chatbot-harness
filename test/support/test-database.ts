import type { Db } from "mongodb";

/**
 * Name of a database for one test file, in the shared Atlas cluster. Atlas refuses names longer than
 * 38 bytes.
 */
export function testDatabaseName(): string {
  return `harness_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/**
 * Removes a test database by dropping its collections. The Atlas user can read and write, but is not
 * allowed to run `dropDatabase`.
 */
export async function dropTestDatabase(db: Db): Promise<void> {
  if (!db.databaseName.startsWith("harness_test_")) {
    throw new Error(`${db.databaseName} is not a test database`);
  }
  const collections = await db.collections();
  await Promise.all(collections.map((collection) => collection.drop()));
}
