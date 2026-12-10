use super::DiagramRole;

pub(super) const GITHUB: &str = include_str!("../../assets/icons/mark-github-16.svg");

pub(super) const GROUP: &str = include_str!("../../assets/icons/package-16.svg");

pub(super) const SIZE: f64 = 16.;
pub(super) const TITLE_SPACE: f64 = SIZE + 8.;
pub(super) const LICENSE: &str = include_str!("../../assets/icons/OCTICONS-LICENSE.txt");

pub(super) fn svg(role: DiagramRole) -> &'static str {
    match role {
        DiagramRole::Logic => include_str!("../../assets/icons/code-square-16.svg"),
        DiagramRole::Decision => include_str!("../../assets/icons/diamond-16.svg"),
        DiagramRole::Database => include_str!("../../assets/icons/database-16.svg"),
        DiagramRole::ExternalService => include_str!("../../assets/icons/server-16.svg"),
        DiagramRole::Delay => include_str!("../../assets/icons/clock-16.svg"),
    }
}
