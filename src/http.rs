//! Just enough HTTP/1.1 to call the node's `host_api` on loopback. Std only,
//! so the plugin needs no network stack and never speaks beyond 127.0.0.1
//! (taken from `pom-plugin-whisper.cpp`, client half only).

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

fn read_head<R: BufRead>(reader: &mut R) -> std::io::Result<Vec<String>> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        let line = line.trim_end_matches(['\r', '\n']).to_owned();
        if line.is_empty() {
            return Ok(lines);
        }
        if lines.len() > 100 {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        lines.push(line);
    }
}

fn parse_headers(lines: &[String]) -> BTreeMap<String, String> {
    lines
        .iter()
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect()
}

pub struct Body {
    reader: BufReader<TcpStream>,
    chunked: bool,
    /// Bytes left in the current chunk, or in the whole body.
    left: Option<usize>,
    done: bool,
}

impl Read for Body {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.done || buffer.is_empty() {
            return Ok(0);
        }
        if self.chunked && self.left.is_none_or(|left| left == 0) {
            if self.left == Some(0) {
                let mut crlf = String::new();
                self.reader.read_line(&mut crlf)?;
            }
            let mut size = String::new();
            self.reader.read_line(&mut size)?;
            let size = usize::from_str_radix(size.trim().split(';').next().unwrap_or("0"), 16)
                .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.left = Some(size);
        }
        let limit = match self.left {
            Some(left) => buffer.len().min(left),
            None => buffer.len(),
        };
        let read = self.reader.read(&mut buffer[..limit])?;
        if let Some(left) = self.left.as_mut() {
            *left -= read;
            if !self.chunked && *left == 0 {
                self.done = true;
            }
        }
        if read == 0 {
            self.done = true;
        }
        Ok(read)
    }
}

pub struct Response {
    pub status: u16,
    pub body: BufReader<Body>,
}

/// One request to a loopback server; the body is read as it arrives.
pub fn request(
    method: &str,
    port: u16,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> std::io::Result<Response> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let body = body.unwrap_or_default();
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\ncontent-length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()?;
    let mut reader = BufReader::new(stream);
    let lines = read_head(&mut reader)?;
    let status = lines
        .first()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .ok_or(std::io::ErrorKind::InvalidData)?;
    let headers = parse_headers(&lines[1..]);
    let chunked = headers
        .get("transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    let left = if chunked {
        None
    } else {
        headers
            .get("content-length")
            .and_then(|value| value.parse().ok())
    };
    Ok(Response {
        status,
        body: BufReader::new(Body {
            reader,
            chunked,
            done: left == Some(0),
            left,
        }),
    })
}
