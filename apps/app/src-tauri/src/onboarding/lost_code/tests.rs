use crate::onboarding::{
    fixture::{Scene, again, closed, press, shown},
    recovery::unconfirmed,
};

#[tokio::test]
async fn damage_is_said_until_its_owner_has_read_it() {
    let scene = Scene::new();
    scene.keep(9, &[1; 20]);
    let damaged = scene.kept();
    let mut panel = unconfirmed(&scene.keeper()).await.unwrap();
    let form = shown(&*panel);
    assert_eq!(form["title"], "Your recovery code is gone");
    assert!(form.to_string().contains("nobody can open a backup"));
    again(panel.press(press("read", &[], &[])).await);
    drop(panel);
    assert_eq!(scene.kept(), damaged);

    scene.codes.ignore_removes(true).unwrap();
    let mut panel = unconfirmed(&scene.keeper()).await.unwrap();
    closed(panel.press(press("close", &[], &[])).await);
    scene.codes.ignore_removes(false).unwrap();
    let mut panel = unconfirmed(&scene.keeper()).await.unwrap();
    closed(panel.press(press("close", &[], &[])).await);
    assert_eq!(scene.kept(), None);
    assert!(unconfirmed(&scene.keeper()).await.is_none());
}
