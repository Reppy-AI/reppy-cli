Reppy CLI
=========

A command-line client for Reppy's assistant connector, the MCP server at
https://api.reppyai.com/mcp. It connects the way Claude or ChatGPT do when you
add Reppy as a custom connector: it discovers the server's OAuth metadata,
registers itself, and signs you in with your Reppy account in the browser
(OAuth 2.1 with PKCE and a loopback redirect). Node.js 22+, standard library
only, no runtime dependencies. MIT licensed.

Install
-------

From a local checkout::

    npm test
    npm install --global .

The same commands run without a global install as ``node src/cli.js <command>``.

Commands
--------

::

    reppy login                       sign in with your Reppy account in the browser
    reppy tools                       list the tools the connector offers
    reppy call <tool> [json-args]     call one tool, e.g. reppy call list_workouts '{"limit":5}'
    reppy logout                      revoke this connection and drop the saved tokens

Options: ``--json`` prints raw JSON-RPC responses; ``--api <base>`` points at
another Reppy API (default https://api.reppyai.com). A tool error exits with
status 2.

What it can do
--------------

Reading is free on every Reppy account: profile, workouts, exercise history,
routines, the week plan, the exercise catalogue, bodyweight and measurements,
and a progress summary. Changes (routines, the week plan, goals, bodyweight and
measurement entries, set corrections) need Reppy Pro. Every change is checked
against the same rules the Reppy Coach uses, shows up in the app, and can be
undone there. Nothing can be deleted through the connector.

Tokens and privacy
------------------

Tokens are saved in ``~/.config/reppy-cli/<host>.json`` with mode 0600 and
refreshed automatically. ``reppy logout`` revokes the refresh token and, when
it can, the connection in Reppy; you can also disconnect any assistant in
Reppy's Settings.

Test accounts
-------------

For automated checks, ``reppy login --email e2e-<name>@reppyai.com
--password-env <VAR>`` signs a test account in without a browser, using the
password held in the environment variable ``<VAR>``. Test addresses receive no
email, so there is no emailed-code path. With no password and a Clerk secret
key in ``REPPY_CLERK_SECRET_KEY``, it falls back to a one-time sign-in ticket.
A headless sign-in also keeps the app session, which enables
``reppy app <METHOD> <path> [json-body]`` against the Reppy app API and lets
``reppy logout`` revoke the connection in Reppy.
