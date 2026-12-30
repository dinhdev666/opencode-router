use wasm_bindgen::JsCast;

fn main() {
    console_error_panic_hook::set_once();
    okr_web::theme::init_theme();
    let root = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.get_element_by_id("root"))
        .and_then(|e| e.dyn_into::<web_sys::HtmlElement>().ok())
        .expect("Dashboard root element #root is missing from index.html");
    let owner = leptos::mount::mount_to(root, okr_web::app::App);
    owner.forget();
}
