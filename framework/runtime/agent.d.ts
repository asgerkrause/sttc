export type Step = { ref: string; action: 'open' | 'close' }

export type AgentOptions = {
  allow?: (request: Readonly<Step & { name: string; source: 'agent' }>) => boolean | Promise<boolean>
}

export type Disclosure = { ref: string; name: string; open: boolean; links: string[] }

export function createAgent(options?: AgentOptions): {
  snapshot(): Disclosure[]
  query(name: string): Disclosure[]
  act(step: Step): Promise<boolean>
}
