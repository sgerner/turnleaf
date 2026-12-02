let resetGeneration = 0;

export function getDatabaseResetGeneration(): number {
  return resetGeneration;
}

export function advanceDatabaseResetGeneration(): number {
  resetGeneration += 1;
  return resetGeneration;
}
