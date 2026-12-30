# Guess a Number

This example is a small game. The program picks a number from 1 to 100, and you guess until you find it. After each guess, it tells you whether you were too high or too low. It shows how Cant handles loops, input and errors.

If you're new to Cant, start with [Hello World](hello-world.md).

## Setting up

First, we bring in the modules we need: `IO` to write messages and read guesses, `Math` to pick a random number, and `Conversion` to turn what you type into a number

```cant
import IO
import Math
import Conversion
```

Next, we define a constant for the largest number the program can pick

```cant
const MAX_NUMBER := 100
```

## Picking a number

The whole game is one `Action`. It has two loops, one inside the other: each pass of the outer loop is a new game, and each pass of the inner loop is one guess

```cant
action MainLoop(): NUMBER
    body
        while true
            // We know the range is fine here, so we just ignore InvalidRange
            target := ignore Math::randomWhole(low := 1, high := MAX_NUMBER)
            while true
```

`Math::randomWhole` can give an `InvalidRange` error, when there is no whole number from `low` to `high`. Cant won't let us use `target` until we've said what to do about that. There is always a whole number from 1 to 100, so we use `ignore`, which says that we don't expect the error. If we were wrong, the program would panic, which means it stops with a message.

We could also have checked for the error, as we do below, or left it to whatever runs `MainLoop`, by adding `raises InvalidRange` after its return type.

`target` can't be given another value during a game, because every identifier in Cant is a constant. Each pass of the outer loop makes a new `target`, which is how each game gets its own number.

## Reading a guess

We ask for a guess, and read the line you type

```cant
                IO::write("\nGuess a number\n")
                input := IO::readline()
```

`input` might not hold any text yet. Reading can fail, so we check for that first with `instanceOf`. Inside the `if`, Cant knows that `input` is a `StreamError`, so we can use its `data` to say what went wrong

```cant
                if input instanceOf IO::StreamError
                    IO::write("OOPS: ${input.data.reason}")
                    return -1
```

There might also be nothing left to read, such as when you press Ctrl+D. `isEmpty` checks for that. We treat pressing Enter without typing anything the same way, and end the game

```cant
                if isEmpty input or input == ""
                    IO::write("Quitter!\n")
                    return 0
```

A `return` ends the whole `Action`, however many loops it is inside.

Both checks end in a `return`, so from here on Cant knows that `input` is `TEXT`, and we can use it in a message

```cant
                IO::write("You guessed ${input}\n")
```

## Turning it into a number

`input` is `TEXT`, even if you typed `42`, so we convert it before comparing it with `target`

```cant
                guess := Conversion::textToNumber(input)
```

That gives an error if the text isn't a number. We ask for a number, and use `continue` to skip the rest of this pass and go back to the top of the inner loop for another guess

```cant
                if guess instanceOf NotANumber
                    IO::write("Please only enter numbers")
                    continue
                else if guess instanceOf InvalidBase
                    return 1
```

`textToNumber` can also give `InvalidBase`, because it can read numbers in other bases, such as binary. We use the usual base 10, so this won't happen, but we check for it anyway, to rule out every error `guess` could hold.

## Checking the guess

With both errors ruled out, `guess` is a `NUMBER`, and we can compare it with `target`

```cant
                if target < guess
                    IO::write("Too high")
                    continue
                else if target > guess
                    IO::write("Too low")
                    continue
                else
                    IO::write("You got it right")
                    break
```

A wrong guess uses `continue` to go around again. A right one uses `break`, which ends the inner loop, but not the outer one. So the outer loop starts its next pass, with a new number to guess.

Nothing breaks out of the outer loop, so the only ways to stop playing are the `return`s inside it. Cant can tell, so we don't need another `return` at the end of the `Action`.

## Exit codes

`MainLoop` returns a `NUMBER`. As it is run by a `Start` trigger, that number becomes the program's exit code, which tells your shell how the program went. We return 0 when you quit, which means that nothing went wrong, and another number when something did. A negative number counts back from 256, so your shell shows `-1` as 255.

## Starting the game

Finally, we invoke the `Action` when the program starts

```cant
trigger MainLoop on Start
```

## Playing it

Run it from the root of this repository with

```sh
cant run examples/guess-a-number.cant
```

A game looks something like this

```text
Guess a number
50
You guessed 50
Too high
Guess a number
lots
You guessed lots
Please only enter numbers
Guess a number
25
You guessed 25
You got it right
Guess a number

Quitter!
```

The full program is in [guess-a-number.cant](guess-a-number.cant).
