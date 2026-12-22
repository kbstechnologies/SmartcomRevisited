# Managing servers with SmartCOM

A guide to what surrounds the terminal: reaching servers, their files, health,
services and automation. For scripts and AI assistants see [API.md](API.md).

## Reaching servers

Double-click a connection, or tick several and connect to them together. **How to
reach it** in the connection form chooses the route:

| Route | What it does |
| --- | --- |
| Directly | SSH to the address |
| Through jump hosts | SSH through one or more saved connections, in order |
| Through AWS Session Manager | SSH through AWS, with no open port and no public address |

Terminals, files, health checks, services and automation use the same route. The SSH
session always runs end to end, so nothing in between sees a password.

**Host keys.** SmartCOM asks once about a new server and shows its fingerprint. If the
key later changes it warns you and does not connect until you decide. Keys in
`~/.ssh/known_hosts` are trusted. Anything running with nobody watching never accepts
a new key. Review them under **Settings, Security**.

**Codes and Duo.** When a server asks for a code or a Duo choice, a dialog shows its
question. Background work never answers such questions, so servers that need a code
each time can be watched only while a terminal to them is open.

**Import.** The connection list can import `~/.ssh/config`, including `ProxyJump` and
Session Manager entries, and it can find servers in AWS.

### AWS

SmartCOM speaks Session Manager itself. The AWS command line and its plugin are not needed.

1. Open the AWS screen from the connection list. Profiles in `~/.aws` are already there.
2. **Add an account** if you need to:
   - *IAM Identity Center (SSO)*: enter the start URL, sign in with your browser, then
     tick the accounts and roles.
   - *Access key*: optionally with a role to assume and an MFA device.
   - *Other accounts in an organization*: lists the organization from an account that is
     allowed to, then reaches each account through a role of the same name.
3. **Find servers** lists EC2 instances and Session Manager nodes in the accounts and
   regions you choose. Tags named company, environment and role fill in those details.

When a sign-in has expired, connecting opens the browser for you. A connection needs:

- on the instance, a running SSM agent, a role that allows Systems Manager, and an SSH server;
- for you, `ssm:StartSession` on the instance and on the document `AWS-StartSSHSession`,
  plus `ssm:TerminateSession` for your own sessions;
- for finding servers, `ec2:DescribeInstances` and `ssm:DescribeInstanceInformation`;
- for organizations, `organizations:ListAccounts` and `sts:AssumeRole` on the role.

If AWS refuses, SmartCOM shows its reason and stops there.

### Tunnels and VS Code

Under **Servers**, pick a server and open **VS Code and tunnels**.

- A **tunnel** is a port on this computer that leads to an address the server can reach,
  such as a database. Only this computer can use it, and it closes with SmartCOM.
- **Open in VS Code** opens the server, or a folder on it, with VS Code's *Remote - SSH*
  extension. The first time, SmartCOM asks to add one `Include` line to `~/.ssh/config`;
  servers go in a separate file, without passwords. VS Code signs in by itself, so it
  asks for a password or code if one is needed. For a server behind a jump host or
  Session Manager, keep SmartCOM open: it carries the connection.

## Files

Open **Files** for the focused session. Right-click for rename, move, copy, permissions,
search and delete. Double-click a text file to edit it; SmartCOM warns if it changed on
the server meanwhile. *Edit in VS Code* saves back each time you save there.

**Compare or sync folders** works between this computer and a server, or two servers. It
always lists what would change before doing it. Deleting extras is off unless you turn
it on. A saved sync can be scheduled as a task.

## Health

Open **Servers**. A server is not watched until you turn it on under **Watching**.

- *Everything* reads CPU, memory, disk, load, network and services on Linux, over SSH,
  without opening a terminal.
- *Only that it answers* suits switches and appliances.
- Extra checks: web addresses, ports, services, databases, a Prometheus query, or any
  command that follows the Nagios exit codes.

Limits are set per server. Two failed checks in a row are needed before a server counts as
unreachable. A server whose checks stop arriving is shown as *stale*, not healthy.
Alerts can also be posted to a web address, such as a NOC or chat webhook. For
Prometheus, see [API.md](API.md#prometheus).

Checks run while SmartCOM is open.

## Services and logs

**Services** lists systemd services, failed ones first. Starting, stopping, restarting
and reloading always ask first, and say when the server is production. If `sudo` needs a
password you are asked for it; it is used once and not kept. SmartCOM never restarts
anything by itself. A scheduled task can, if you write one that does.

## Automation

A **task** is a list of steps, or a saved folder sync, with the servers it runs on. Start
from a template or from nothing. Tasks can run by hand, on a schedule, or after another
task.

- **Variables** are used as `"$NAME"`. They reach the server as values and cannot turn
  into commands. Secret ones are asked for at each run and never saved, so a task with
  a secret cannot run on a schedule.
- **Dry run** checks the shell syntax on each server and shows the commands, without running them.
- **Servers at once**, **stop after this many fail**, **tries again** and time limits keep
  a bad change from spreading.
- **Production** servers are skipped in runs nobody is watching unless the task says
  otherwise. By hand, you confirm the list.
- `sudo` in a task has to work without a password: use `sudo -n`.

To run one command on several servers, tick them under **Servers**.

Schedules run while SmartCOM is open. A task can be told to catch up on a missed run.

## Production safeguards

Set a connection's environment to *Production*. Buttons, tldr commands and broadcast then
ask before their first use in a session, service actions say so, unattended tasks skip
it, and the API always asks.

## Records

The audit log holds commands, buttons, file changes, service actions, tasks and every API
request, with recognisable secrets hidden. **Past sessions**, in the same window, finds
earlier terminals by server, or by what was on screen if the session was logged.

## Lock

**Settings, Security** sets a passphrase. SmartCOM then locks when the computer has been
idle, when it is locked, or from the command palette. Terminals and schedules carry on.
The lock protects an unattended screen. It does not encrypt what is on the computer.
