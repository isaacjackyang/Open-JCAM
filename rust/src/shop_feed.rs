//! Optional loopback relay for shop endpoints without browser CORS support.
//! The operator chooses fixed URLs at host startup. Clients choose only a role.
use std::ffi::OsStr;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const LIMIT: usize = 2 * 1024 * 1024;
const CONFIG: (u16, &str) = (422, "Check the fixed factory feed configuration");
const UNAVAILABLE: (u16, &str) = (503, "Factory feed unavailable or invalid");
type Error = (u16, &'static str);
static CNC: Mutex<()> = Mutex::new(());
static MES: Mutex<()> = Mutex::new(());
static ERP: Mutex<()> = Mutex::new(());
static STATION: Mutex<()> = Mutex::new(());

/// Do not pass the feed configuration on to the browser or engine workers.
pub(super) fn child_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_remove("OPEN_JCAM_CNC_URL")
        .env_remove("OPEN_JCAM_MES_URL")
        .env_remove("OPEN_JCAM_MES_TOKEN")
        .env_remove("OPEN_JCAM_ERP_URL")
        .env_remove("OPEN_JCAM_ERP_TOKEN")
        .env_remove("OPEN_JCAM_STATION_URL")
        .env_remove("OPEN_JCAM_STATION_TOKEN");
    cmd
}

fn config(url: &str, token: &str) -> Result<String, Error> {
    let target = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or(CONFIG)?;
    let authority = target.split(['/', '?']).next().unwrap_or("");
    // One quoted value per line. Prevent config escapes, userinfo and fragments.
    if authority.is_empty()
        || authority.contains('@')
        || url.len() > 4096
        || !url
            .bytes()
            .all(|b| b.is_ascii_graphic() && !matches!(b, b'"' | b'\\' | b'#'))
    {
        return Err(CONFIG);
    }
    let mut input = format!("url = \"{url}\"\n");
    if !token.is_empty() {
        if !url.starts_with("https://")
            || token.len() > 4096
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
        {
            return Err(CONFIG);
        }
        input.push_str(&format!("header = \"Authorization: Bearer {token}\"\n"));
    }
    Ok(input)
}

fn curl() -> Result<Command, Error> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let system = std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or(CONFIG)?);
        if !system.is_absolute() {
            return Err(CONFIG);
        }
        let mut cmd = Command::new(system.join("System32").join("curl.exe"));
        cmd.env_clear()
            .env("SystemRoot", system)
            .creation_flags(0x08000000);
        Ok(cmd)
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("/usr/bin/curl");
        cmd.env_clear();
        Ok(cmd)
    }
}

fn get(input: &str, peer: Option<&TcpStream>) -> Result<Vec<u8>, Error> {
    // Ignore .curlrc, URL expansion, proxies, redirects and response headers.
    // Secrets stay out of process listings, files, diagnostics and the page.
    let mut child = curl()?
        .args([
            "-q",
            "--silent",
            "--globoff",
            "--proto",
            "=http,https",
            "--noproxy",
            "*",
            "--disallow-username-in-url",
            "--path-as-is",
            "--connect-timeout",
            "3",
            "--max-time",
            "8",
            "--max-filesize",
            &LIMIT.to_string(),
            "--header",
            "Cache-Control: no-cache",
            "--write-out",
            "%{http_code}",
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| (503, "System curl is unavailable"))?;
    // Also enforce a limit for chunked responses on older versions of curl.
    let stdout = child.stdout.take().unwrap();
    let pump = std::thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take((LIMIT + 4) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let result = (|| {
        if pump.is_err() {
            return Err(UNAVAILABLE);
        }
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .map_err(|_| UNAVAILABLE)?;
        let start = Instant::now();
        loop {
            if let Some(status) = child.try_wait().map_err(|_| UNAVAILABLE)? {
                return status.success().then_some(()).ok_or(UNAVAILABLE);
            }
            if start.elapsed() > Duration::from_secs(9)
                || peer.is_some_and(|p| super::peer_closed(p).unwrap_or(true))
            {
                return Err(UNAVAILABLE);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let bytes = pump
        .map_err(|_| UNAVAILABLE)?
        .join()
        .map_err(|_| UNAVAILABLE)?
        .map_err(|_| UNAVAILABLE)?;
    result?;
    Ok(bytes)
}

pub(super) fn read(path: &str, peer: &TcpStream) -> Result<String, Error> {
    let (key, lock) = match path {
        "/factory-feed/cnc" => ("OPEN_JCAM_CNC_URL", &CNC),
        "/factory-feed/mes" => ("OPEN_JCAM_MES_URL", &MES),
        "/factory-feed/erp" => ("OPEN_JCAM_ERP_URL", &ERP),
        "/factory-feed/station" => ("OPEN_JCAM_STATION_URL", &STATION),
        _ => return Err(CONFIG),
    };
    let _permit = lock.try_lock().map_err(|_| (503, "Factory feed busy"))?;
    let url = std::env::var(key).map_err(|_| CONFIG)?;
    let token = if path != "/factory-feed/cnc" {
        std::env::var_os(match path {
            "/factory-feed/mes" => "OPEN_JCAM_MES_TOKEN",
            "/factory-feed/station" => "OPEN_JCAM_STATION_TOKEN",
            _ => "OPEN_JCAM_ERP_TOKEN",
        })
        .unwrap_or_default()
        .into_string()
        .map_err(|_| CONFIG)?
    } else {
        String::new()
    };
    fetch(&url, &token, Some(peer))
}

pub(crate) fn background(url: &str, token: &str) -> Result<String, String> {
    fetch(url, token, None).map_err(|e| e.1.to_owned())
}

fn fetch(url: &str, token: &str, peer: Option<&TcpStream>) -> Result<String, Error> {
    let mut bytes = get(&config(url, token)?, peer)?;
    // Reject redirects and partial/error documents even when curl exited 0.
    if bytes.len() > LIMIT + 3 || !bytes.ends_with(b"200") {
        return Err(UNAVAILABLE);
    }
    bytes.truncate(bytes.len() - 3);
    let text = String::from_utf8(bytes).map_err(|_| UNAVAILABLE)?;
    if text.trim().is_empty() || text.contains(url) || (!token.is_empty() && text.contains(token)) {
        return Err(UNAVAILABLE);
    }
    Ok(text)
}

#[test]
fn feed_configuration_is_one_fixed_request() {
    for bad in [
        "file:///data",
        "http://",
        "https://user:pw@host",
        "http://x#fragment",
        "https://a/\nurl=x",
        "https://x/\"test",
        "https://x/\\path",
    ] {
        assert!(config(bad, "").is_err());
    }
    assert!(config("http://mes/", "secret").is_err());
    assert!(config("https://mes/", "secret\r\nCookie:x").is_err());
    let input = config("https://mes/?id=2", "ref.123+/=").unwrap();
    assert_eq!(
        input,
        "url = \"https://mes/?id=2\"\nheader = \"Authorization: Bearer ref.123+/=\"\n"
    );
}
