// On Windows the backend can cancel the .cmd shim before taskkill discovers
// its node child. A sleeping fake must not outlive that shim and lock the repo.
if (process.platform === 'win32') {
  const parent = process.ppid
  setInterval(() => {
    try { process.kill(parent, 0) } catch (error) {
      if (error.code === 'ESRCH') process.exit(143)
    }
  }, 100).unref()
}
