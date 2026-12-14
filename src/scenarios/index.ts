/**
 * Scenario registry. A map opts in with `MapDef.scenario = '<id>'`; a game registers its
 * scenarios with `registerScenario` (on the main thread and in its simulation worker).
 */
import type { Scenario } from '../population/scenario';

export const SCENARIOS: Record<string, Scenario> = {};

/** Adds (or replaces) a scenario. */
export function registerScenario(scenario: Scenario): void {
  SCENARIOS[scenario.id] = scenario;
}
