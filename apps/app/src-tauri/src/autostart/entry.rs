//! The text of each system's entry. All three are built on every system, so all three are tested
//! everywhere.

use std::path::PathBuf;

use super::Blocked;
use super::launch::{MINIMIZED, PROFILE};

/// Windows documents 260 characters as the longest command in a Run value.
const LONGEST_COMMAND: usize = 260;

/// The program to start for one profile, without its window.
#[derive(Clone, Debug)]
pub struct Target {
    /// This profile's identifier, which names the entry.
    pub identifier: String,
    /// The installed app's identifier, the same for every profile.
    pub application: String,
    pub program: PathBuf,
    pub profile: Option<String>,
}

impl Target {
    /// Refuses a path an entry can't hold, or one that is only valid until the app is moved.
    fn program(&self, is_full: fn(&str) -> bool) -> Result<&str, Blocked> {
        let program = self.program.to_str().ok_or(Blocked::Path)?;
        if !is_full(program) || program.chars().any(char::is_control) {
            return Err(Blocked::Path);
        }
        if program.contains("/AppTranslocation/") {
            return Err(Blocked::Translocated);
        }
        Ok(program)
    }

    fn arguments(&self) -> Vec<&str> {
        let mut arguments = Vec::new();
        if let Some(profile) = &self.profile {
            arguments.extend([PROFILE, profile]);
        }
        arguments.push(MINIMIZED);
        arguments
    }

    fn name(&self) -> String {
        match &self.profile {
            Some(profile) => format!("DraftYak ({profile})"),
            None => "DraftYak".to_owned(),
        }
    }
}

// The standard library only knows the paths of the system it was built for.
fn windows_path(program: &str) -> bool {
    program.starts_with('\\') || program.get(1..3) == Some(r":\")
}

fn unix_path(program: &str) -> bool {
    program.starts_with('/')
}

/// Windows: the command line of a Run value. The path is quoted, because an unquoted one with a space
/// could start another program.
pub fn run_value(target: &Target) -> Result<String, Blocked> {
    let program = target.program(windows_path)?;
    let program = match program.strip_prefix(r"\\?\") {
        Some(plain) if plain.as_bytes().get(1) == Some(&b':') => plain,
        Some(_) => return Err(Blocked::Path),
        None => program,
    };
    if program.contains('"') {
        return Err(Blocked::Path);
    }
    let command = format!("\"{program}\" {}", target.arguments().join(" "));
    if command.encode_utf16().count() > LONGEST_COMMAND {
        return Err(Blocked::Path);
    }
    Ok(command)
}

/// Linux: a desktop entry for the XDG autostart folder.
pub fn desktop_entry(target: &Target) -> Result<String, Blocked> {
    let exec: Vec<_> = std::iter::once(target.program(unix_path)?)
        .chain(target.arguments())
        .map(exec_argument)
        .collect();
    Ok(format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName={}\nExec={}\nTerminal=false\n\
         X-GNOME-Autostart-enabled=true\n",
        target.name(),
        exec.join(" "),
    ))
}

/// One quoted argument of `Exec`: escaped once inside its quotes, `%` doubled, and every backslash
/// doubled again because the value itself is an escaped string.
pub(crate) fn exec_argument(argument: &str) -> String {
    let mut quoted = String::from("\"");
    for c in argument.chars() {
        match c {
            '"' | '`' | '$' | '\\' => {
                quoted.push('\\');
                quoted.push(c);
            }
            '%' => quoted.push_str("%%"),
            _ => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted.replace('\\', r"\\")
}

/// Whether the desktop, or the user by hand, switched this entry off.
pub fn desktop_entry_is_off(content: &str) -> bool {
    content
        .lines()
        .map(str::trim)
        .skip_while(|line| *line != "[Desktop Entry]")
        .skip(1)
        .take_while(|line| !line.starts_with('['))
        .filter_map(|line| line.split_once('='))
        .any(|(key, value)| {
            matches!(
                (key.trim_end(), value.trim_start()),
                ("Hidden", "true") | ("X-GNOME-Autostart-enabled", "false")
            )
        })
}

/// macOS: a LaunchAgent of this user. The system lists it as DraftYak under Allow in the Background,
/// where the user can switch it off without this file changing.
pub fn launch_agent(target: &Target) -> Result<String, Blocked> {
    let arguments: String = std::iter::once(target.program(unix_path)?)
        .chain(target.arguments())
        .map(|argument| format!("<string>{}</string>\n", xml(argument)))
        .collect();
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \
         \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n<dict>\n\
         <key>Label</key>\n<string>{}</string>\n\
         <key>AssociatedBundleIdentifiers</key>\n<string>{}</string>\n\
         <key>ProgramArguments</key>\n<array>\n{arguments}</array>\n\
         <key>LimitLoadToSessionType</key>\n<string>Aqua</string>\n\
         <key>ProcessType</key>\n<string>Interactive</string>\n\
         <key>RunAtLoad</key>\n<true/>\n\
         </dict>\n</plist>\n",
        xml(&target.identifier),
        xml(&target.application),
    ))
}

pub fn launch_agent_is_off(content: &str) -> bool {
    content
        .split_once("<key>Disabled</key>")
        .is_some_and(|(_, value)| value.trim_start().starts_with("<true/>"))
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
