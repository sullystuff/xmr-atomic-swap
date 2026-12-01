// Runs in every test file: whatever temporary directories the file made are removed when it ends, pass or fail.
import { afterAll } from 'vitest';
import { removeTestDirs } from './tmp.js';

afterAll(() => {
  removeTestDirs();
});
