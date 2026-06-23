1. Install packages

```sh
pnpm add drizzle-orm
pnpm add -D drizzle-kit
```

2. Initialize the driver and make a query

node:sqlite

```ts
import { drizzle } from "drizzle-orm/node-sqlite";

const db = drizzle(process.env.DB_FILE_NAME);

const result = await db.execute("select 1");
```

node:sqlite with config

```ts
import { drizzle } from "drizzle-orm/node-sqlite";

// You can specify any property from the node-sqlite connection options
const db = drizzle({ connection: { path: process.env.DB_FILE_NAME } });

const result = await db.execute("select 1");
```

If you need to provide your existing driver

```ts
import { drizzle } from "drizzle-orm/node-sqlite";
import { DatabaseSync } from "node:sqlite";

const sqlite = new DatabaseSync("sqlite.db");
const db = drizzle({ client: sqlite });

const result = await db.execute("select 1");
```
