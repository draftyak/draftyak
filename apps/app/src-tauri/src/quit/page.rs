//! The Quit window's page, built from fixed text and escaped values.

use draftyak_protocol::scheduled_summary::ScheduledSummary;

use super::flow::{List, Page};
use crate::tray::send::{address, others, when};

const TEMPLATE: &str = include_str!("../../../quit/index.html");
const CONTENT: &str = "<!-- content -->";
/// The hub cuts a recipient at 512 bytes, so the page shows all it gets.
const WHOLE: usize = 512;

const WINDOW: &str = "Each send has a window of 15 minutes to 24 hours after its time. If DraftYak \
    is still closed when that window ends, the send is never made late: it needs your approval \
    again.";

/// The list holds only sends with a time. An approved message also waits for its undo time.
const JUST_APPROVED: &str = "A message you approved a moment ago may not have gone out yet. If \
    DraftYak is still closed 15 minutes after your approval, that message needs your approval again.";

pub fn html(number: u64, page: &Page) -> String {
    let content = match page {
        Page::Ask(list) => ask(number, list),
        Page::Stopping => "<h1>Quitting DraftYak</h1>\n<p role=\"status\">Nothing new is sent. \
            DraftYak finishes what is already going out, for at most ten seconds.</p>"
            .to_owned(),
    };
    let (before, after) = TEMPLATE
        .split_once(CONTENT)
        .expect("the page has one place for its content");
    [before, &content, after].concat()
}

fn ask(number: u64, list: &List) -> String {
    let mut text = String::from("<h1>Quit DraftYak?</h1>\n");
    if list.changed {
        text += "<p class=\"notice\" role=\"alert\">Something changed since you chose. Check the list \
            again.</p>\n";
    }
    text += &match &list.summary {
        None => format!(
            "<p class=\"notice\">DraftYak can't read your scheduled sends right now, so quitting \
             may stop some you don't see here.</p>\n<p>{WINDOW}</p>\n"
        ),
        Some(summary) => sends(summary),
    };
    text + &format!(
        "<p>{JUST_APPROVED}</p>\n\
         <div class=\"choices\">\n\
         <form id=\"keep\" action=\"/keep\"><button autofocus>Keep running</button></form>\n\
         <form action=\"/quit/{number}\"><button>Quit anyway</button></form>\n</div>"
    )
}

fn sends(summary: &ScheduledSummary) -> String {
    let count = summary.scheduled_count();
    let mut text = match count {
        0 => {
            return "<p>Nothing is scheduled. While DraftYak is closed, it doesn't sync or answer \
                your apps.</p>\n"
                .to_owned();
        }
        1 => "<p>1 scheduled send can't go out while DraftYak is closed.</p>\n".to_owned(),
        _ => format!("<p>{count} scheduled sends can't go out while DraftYak is closed.</p>\n"),
    };
    text += "<table>\n<thead><tr><th scope=\"col\">Time</th><th scope=\"col\">Account</th>\
        <th scope=\"col\">Recipient</th></tr></thead>\n<tbody>\n";
    for item in summary.items() {
        let when = when(item);
        let approved = when.approved_as.map_or_else(String::new, |time| {
            format!("<br><small>approved as {}</small>", escape(&time))
        });
        text += &format!(
            "<tr><td>{} <small>{}</small>{approved}</td><td>{}</td><td><bdi>{}</bdi>{}</td></tr>\n",
            escape(&when.local),
            escape(&when.zone),
            escape(item.alias()),
            escape(&address(item, WHOLE)),
            others(item),
        );
    }
    text += "</tbody>\n</table>\n";
    let more = count.saturating_sub(summary.items().len() as u64);
    if more > 0 {
        text += &format!("<p>and {more} more after these</p>\n");
    }
    text + &format!("<p>{WINDOW}</p>\n")
}

fn escape(text: &str) -> String {
    let mut safe = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => safe.push_str("&amp;"),
            '<' => safe.push_str("&lt;"),
            '>' => safe.push_str("&gt;"),
            '"' => safe.push_str("&quot;"),
            '\'' => safe.push_str("&#39;"),
            _ => safe.push(c),
        }
    }
    safe
}
