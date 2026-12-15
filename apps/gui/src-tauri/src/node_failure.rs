// Only return fixed categories or an OS exit code. Stderr can contain credentials,
// paths, and arguments from other tools and must not be written to the status file.
pub(super) fn classify(line: &str) -> Option<&'static str> {
    if line.contains("cannot open local node store") {
        return Some(if line.contains("database comes from a newer") {
            "database-newer"
        } else if line.contains("migration") {
            "database-migration"
        } else if line.contains("database is locked") {
            "database-locked"
        } else {
            "database-open"
        });
    }
    if line.contains("panicked at") {
        return Some("node-panic");
    }
    if line.starts_with("error:") {
        return Some("node-start");
    }
    None
}

pub(super) fn describe(reason: Option<&str>, code: Option<i32>) -> String {
    let reason = reason.unwrap_or("node-exit");
    match code {
        Some(code) => format!("error: {reason} (0x{:08X})", code as u32),
        None => format!("error: {reason}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn does_not_expose_cli_messages() {
        let failure = classify("error: cannot open local node store secret: database is locked");
        assert_eq!(
            describe(failure, Some(1)),
            "error: database-locked (0x00000001)"
        );
        assert_eq!(
            classify("error: cannot open local node store: migration 1 failed"),
            Some("database-migration")
        );
        assert_eq!(
            classify(
                "error: cannot open local node store: the database comes from a newer CrossAgents"
            ),
            Some("database-newer")
        );
        assert_eq!(classify("warning: token=secret"), None);
    }
    #[test]
    fn preserves_native_exit_status() {
        assert_eq!(
            describe(None, Some(-1073741515)),
            "error: node-exit (0xC0000135)"
        );
    }
}
