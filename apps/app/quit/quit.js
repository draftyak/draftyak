document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") {
		document.getElementById("keep")?.requestSubmit();
	}
});
