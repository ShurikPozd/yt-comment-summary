// Второе нажатие для того, что нельзя вернуть: первое меняет подпись на «Точно?», через 4 с — как было.
export function sure(btn, text) {
  if (btn.dataset.sure) {
    btn.dataset.sure = "";
    return true;
  }
  const was = [...btn.childNodes];
  btn.dataset.sure = "1";
  btn.replaceChildren(text);
  setTimeout(() => {
    btn.dataset.sure = "";
    btn.replaceChildren(...was);
  }, 4000);
  return false;
}
