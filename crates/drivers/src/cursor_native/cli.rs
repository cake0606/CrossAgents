//! CLI identification and model discovery shared by the driver and the account provider.

use std::collections::HashSet;
use std::process::Stdio;
use std::time::Duration;

use crate::locate::{Cli, Locator, PerOs};
use crate::process::hide_console;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Flavor {
    #[default]
    Cursor,
    GrokBuild,
}

impl Flavor {
    pub async fn detect(cli: &Cli) -> Self {
        if cli.version_banner().await.is_some_and(|banner| {
            banner.lines().any(|line| {
                line.trim()
                    .strip_prefix("grok ")
                    .and_then(|version| version.as_bytes().first())
                    .is_some_and(u8::is_ascii_digit)
            })
        }) {
            Self::GrokBuild
        } else {
            Self::Cursor
        }
    }
}

/// Explicit command overrides still need the same version probe as the built-in locator.
pub fn exact_cli(command: Vec<String>) -> Cli {
    let locator = Locator {
        version: PerOs::all(vec!["--version".into()]),
        ..Locator::default()
    };
    Cli::new(command, locator, Default::default())
}

/// Models are listed as bare handles (optionally with labels) by legacy Cursor, and
/// as bulleted handles by Grok Build. Keep CLI order, not the order of model families.
pub fn parse_models(text: &str) -> Vec<(String, String)> {
    let plain = strip_csi(text);
    let mut listed = false;
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for line in plain.lines().map(str::trim) {
        if !listed {
            listed = matches!(line, "Available models" | "Available models:");
            continue;
        }
        if line.is_empty() {
            if models.is_empty() {
                continue;
            }
            break;
        }
        if line.starts_with("Tip:") || line.starts_with("No models available") {
            break;
        }
        let line = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .unwrap_or(line)
            .trim();
        let entry = match line.rsplit_once(" (") {
            Some((entry, flags)) if flags.ends_with(')') => entry,
            _ => line,
        };
        let (id, name) = entry.split_once(" - ").unwrap_or((entry, ""));
        let id = id.trim();
        if id.is_empty()
            || !id.starts_with(|c: char| c.is_ascii_alphanumeric())
            || !id.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/' | '+')
            })
            || !seen.insert(id)
        {
            continue;
        }
        let name = name.trim();
        models.push((
            id.to_owned(),
            if name.is_empty() { id } else { name }.to_owned(),
        ));
    }
    models
}

fn strip_csi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.next_if_eq(&'[').is_some() {
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

pub(super) async fn local_models(command: &[String]) -> Option<Vec<String>> {
    let (program, args) = crate::argv::launch_command(command, vec!["models".into()])?;
    let mut child = tokio::process::Command::new(program);
    child
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    hide_console(&mut child);
    let output = tokio::time::timeout(Duration::from_secs(5), child.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let models: Vec<_> = parse_models(&String::from_utf8_lossy(&output.stdout))
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    (!models.is_empty()).then_some(models)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_grok_bullets_in_cli_order() {
        let text = "You are logged in with cursor.com.\r\n\r\nDefault model: grok-4.7\r\n\r\nAvailable models:\r\n  - auto-smart\r\n  * \x1b[32mgrok-4.7\x1b[0m (default)\r\n  - composer-2.5\r\n  - composer-2.5\r\n  - gpt-6.2-sol\r\n\r\nHelp";
        assert_eq!(
            parse_models(text)
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            ["auto-smart", "grok-4.7", "composer-2.5", "gpt-6.2-sol"]
        );
    }
}
