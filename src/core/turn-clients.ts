export const turnClientsSchema = `
  CREATE TABLE IF NOT EXISTS a2a_turn_clients (
    turn_id TEXT PRIMARY KEY REFERENCES a2a_turns(id) ON DELETE CASCADE,
    client TEXT NOT NULL
  );`;
