//! Real sidecar and disposable echo hub. No saved accounts, device grants or running GUI.
use crossagents_link::{Event, Gate, Invite, Network, Refusal};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

struct EchoGate;

#[async_trait::async_trait]
impl Gate for EchoGate {
    async fn tunnel(&self, token: &str) -> Result<(), Refusal> {
        if token != "echo-only" {
            return Err(Refusal::new("unauthorized", "not the fixture"));
        }
        Ok(())
    }

    async fn redeem(
        &self,
        secret: &str,
        _: &str,
        _: Option<&str>,
    ) -> Result<serde_json::Value, Refusal> {
        if secret != "fixture" {
            return Err(Refusal::new("expired", "not the fixture"));
        }
        Ok(serde_json::json!({"token":"echo-only"}))
    }
}

async fn sidecar(args: &[&str], input: &str) -> Child {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_crossagents-link"));
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
    let mut child = cmd
        .args(args)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{input}\n").as_bytes())
        .await
        .unwrap();
    child
}

#[tokio::test]
#[ignore = "uses public relays; requires working desktop network settings"]
async fn pair_and_reconnect_without_inherited_proxy() {
    let echo = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub = echo.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = echo.accept().await {
            // A closed tunnel can linger until QUIC observes the child exit.
            tokio::spawn(async move {
                let (mut r, mut w) = stream.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    let server = crossagents_link::bind(None, true, &Network::default())
        .await
        .unwrap();
    timeout(Duration::from_secs(25), server.online())
        .await
        .expect("fixture relay unavailable");
    let endpoint = server.id().to_string();
    let (relay, _) = crossagents_link::relay_status(&server).unwrap();
    let cancel = CancellationToken::new();
    tokio::spawn(crossagents_link::serve(
        server,
        hub,
        Arc::new(EchoGate),
        cancel.clone(),
    ));
    // No direct IP hint: the sidecar must be able to reach the relay.
    let code = Invite {
        endpoint: endpoint.clone(),
        relay: Some(relay.clone()),
        custom_relay: false,
        public_addr: None,
        addrs: vec![],
        secret: "fixture".into(),
        host: "test".into(),
        expires: i64::MAX,
    }
    .encode();
    let child = sidecar(&["redeem", "--name", "fixture"], &code).await;
    let reply = timeout(Duration::from_secs(30), child.wait_with_output())
        .await
        .expect("redeem timed out")
        .unwrap();
    assert!(reply.status.success());
    let reply: serde_json::Value = serde_json::from_slice(&reply.stdout).unwrap();
    let token = reply["token"].as_str().unwrap();
    for attempt in 1..=2 {
        eprintln!("redeemed; connecting sidecar {attempt}");
        let mut child = sidecar(
            &["connect", "--endpoint", &endpoint, "--relay", &relay],
            token,
        )
        .await;
        timeout(Duration::from_secs(30), async {
            let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
            let line = lines.next_line().await.unwrap().unwrap();
            let Event::Listening { port } = serde_json::from_str(&line).unwrap() else {
                panic!("no listener")
            };
            let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            tcp.write_all(b"ping").await.unwrap();
            let line = lines.next_line().await.unwrap().unwrap();
            assert!(
                matches!(
                    serde_json::from_str::<Event>(&line),
                    Ok(Event::Connected { .. })
                ),
                "no connection: {line}"
            );
            eprintln!("sidecar {attempt} reached the isolated hub");
            let mut data = [0; 4];
            tcp.read_exact(&mut data).await.unwrap();
            assert_eq!(&data, b"ping");
        })
        .await
        .expect("tunnel timed out");
        child.kill().await.unwrap();
    }
    cancel.cancel();
}
