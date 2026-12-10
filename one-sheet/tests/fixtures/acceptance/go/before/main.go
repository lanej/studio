package sample

func helper(value int) int { return value }

func run(callback func()) int {
    callback()
    return helper(1)
}
