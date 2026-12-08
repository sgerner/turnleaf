import { expect, test, type BenchRunOptions } from 'vitest';
import { calculateVirtualWindow } from './library-virtualization';

// Bind locally so Vitest's module runner export getter is not invoked inside the hot loop.
const calculateWindow = calculateVirtualWindow;

const datasetSizes = [500, 5_000, 10_000];
const scrollPositions = [0, 1_234, 250_000, 1_000_000];

const smokeRunOptions: BenchRunOptions = {
  time: 20,
  warmupTime: 5,
  iterations: 16,
  warmupIterations: 4,
};

test('library virtualization baseline', async ({ bench }) => {
  const isSmokeMode = import.meta.env.MODE === 'smoke';

  for (const itemCount of datasetSizes) {
    const registration = bench(`${itemCount.toLocaleString()} books`, () => {
      for (const scrollTop of scrollPositions) {
        calculateWindow(itemCount, 5, 420, scrollTop, 900, 2);
      }
    });
    const result = isSmokeMode ? await registration.run(smokeRunOptions) : await registration.run();
    expect(result.throughput.mean).toBeGreaterThan(0);
  }
});
