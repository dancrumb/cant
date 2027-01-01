# ToDo

This example is a small HTTP API for a list of things to do. It keeps them in an SQLite database, so they're still there when you restart it. It shows how Cant handles stored entities, HTTP requests and tests.

If you're new to Cant, start with [Hello World](../hello-world.md).

| File | What it holds |
| --- | --- |
| [todo.cant](todo.cant) | The whole API |
| [todo.test.cant](todo.test.cant) | Its tests |
| [sqlite.mjs](sqlite.mjs) | The data store, which keeps entities in SQLite |

## Running it

You need Node.js 22.13 or later, which comes with SQLite, so there's nothing else to install. In this directory, run:

```sh
cant run todo.cant
```

It creates `todos.db` in the current directory, and listens on `http://127.0.0.1:3000`. In another terminal, try:

```sh
curl http://127.0.0.1:3000/todos --json '{ "title": "Buy milk", "notes": "Oat" }'
curl http://127.0.0.1:3000/todos --json '{ "title": "Write docs" }'
curl -X PATCH http://127.0.0.1:3000/todos/1 --json '{ "status": "done" }'
curl "http://127.0.0.1:3000/todos?status=open"
curl -X DELETE http://127.0.0.1:3000/todos/2
```

| Request | What it does |
| --- | --- |
| `GET /todos` | Lists the first 100 todos by title. Add `?status=open` or `?status=done` to choose which |
| `POST /todos` | Adds a todo, from a `title` and optional `notes` |
| `GET /todos/{id}` | Gets one todo |
| `PATCH /todos/{id}` | Changes the `title`, `notes` or `status` that you send |
| `DELETE /todos/{id}` | Removes a todo |

There's no sign-in, so anyone who can reach the program can use it. By default, that's only your own computer.

## How it works

A `Todo` is an `entity`, and its `affinity` says that `Main` stores it. `Main` is the function of that name in `sqlite.mjs`, which is given the parameter `file`.

Each action does one thing, and knows nothing about HTTP. The triggers at the end of the file connect them to requests:

```cant
trigger UpdateTodo on HttpRequest
    endpoint PATCH /todos/{id}
    arguments
        todo := @request.path.id
        title := @request.body.title
        notes := @request.body.notes
        status := @request.body.status
    errors
        BlankTitle := 400
        Errors::NotFound := 404
```

`UpdateTodo` takes a `Todo`, but the path only has its identifier. Cant finds the todo before the action runs, and replies with 404 if there isn't one. It checks the body too, so a `status` other than `open` or `done` is a 400, without any code for it here.

## Describing it

```sh
cant generate openapi todo.cant -o openapi.json
```

This writes an [OpenAPI](https://www.openapis.org) document, which other tools can turn into documentation or a client.

## Testing it

```sh
cant test
```

The tests call the same actions, without a server. Each one starts with nothing stored and keeps its todos in memory, so they never touch `todos.db`.

## The data store

`sqlite.mjs` isn't specific to todos. It makes a table for each entity, so you can copy it into your own program. It can keep fields that are `TEXT`, `NUMBER`, `BOOLEAN`, enums or links to other entities, and the program won't start if an entity has any other kind.

It creates any table that's missing when the program starts. To create them yourself instead, such as to review them first, run:

```sh
cant generate sql todo.cant
```

It doesn't change a table that already exists. If you change the fields in `TodoRecord`, delete `todos.db` to start again, which also deletes your todos.
