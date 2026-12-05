/** Custom selectors in current builds and native selectors in older release fixtures. */
export async function chooseSelect(control, value) {
  if (await control.evaluate(element => element.tagName === 'SELECT')) return control.selectOption(value);
  if (await control.getAttribute('aria-expanded') !== 'true') await control.click();
  const options = control.locator('..').getByRole('option');
  const target = typeof value === 'object' ? value : { value };
  const option = target.label !== undefined ? options.filter({ hasText: target.label })
    : control.locator('..').locator(`[role="option"][data-value=${JSON.stringify(String(target.value))}]`);
  const selectedValue = await option.getAttribute('data-value');
  await option.click();
  return [selectedValue];
}

export async function controlValue(control) {
  return await control.evaluate(element => element.tagName === 'BUTTON')
    ? control.getAttribute('value') : control.inputValue();
}

export async function readSelectOptions(control) {
  if (await control.evaluate(element => element.tagName === 'SELECT')) {
    return control.locator('option').evaluateAll(elements => elements.map(element => ({ value: element.value, text: element.textContent })));
  }
  const wasOpen = await control.getAttribute('aria-expanded') === 'true';
  if (!wasOpen) await control.click();
  const options = await control.locator('..').getByRole('option').evaluateAll(elements => elements.map(element => ({ value: element.getAttribute('data-value'), text: element.textContent })));
  if (!wasOpen) await control.press('Escape');
  return options;
}
