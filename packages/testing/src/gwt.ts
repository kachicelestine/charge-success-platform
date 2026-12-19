/**
 * Given-When-Then specifications for event-producing aggregates:
 * *given* past inputs, *when* new inputs arrive, *then* only the events produced by the
 * new inputs are asserted. Tests read as specifications, not as setup scripts.
 */
export type Decider<S, I, E> = {
  readonly initial: () => S;
  readonly apply: (state: S, input: I) => { readonly state: S; readonly events: readonly E[] };
};

export const specify = <S, I, E>(decider: Decider<S, I, E>) => ({
  given: (...history: readonly I[]) => ({
    when: (...inputs: readonly I[]) => {
      let state = decider.initial();
      for (const h of history) state = decider.apply(state, h).state;
      const events: E[] = [];
      for (const i of inputs) {
        const r = decider.apply(state, i);
        state = r.state;
        events.push(...r.events);
      }
      return { events: events as readonly E[], state };
    },
  }),
});
