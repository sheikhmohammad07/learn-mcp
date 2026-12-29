declare global {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    CONFIRMATION_SECRET: string;
    HYPERDRIVE: Hyperdrive;
  }
}

export {};