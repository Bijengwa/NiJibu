// Loaded before every test file. The suite inserts and deletes rows, so it may only run on a database named *_test.
const name = process.env.DB_NAME || '';
if (!/_test$/.test(name)) {
  console.error(`Refusing to run tests: DB_NAME is "${name}", it must end with "_test". Set it in test/test.env.`);
  process.exit(1);
}
